import * as vscode from 'vscode';
import SerialPort from 'serialport';
import { XModem, SerialLink } from './xmodem';
import { formatHexDump } from './hexDump';
import { RemoteCcpClient, RemoteCcpFile } from './remoteCcp';
import { TransferQueue, ConnectionResetError } from './transferQueue';
import { ListingLine } from './listingFile';
import {
	ensureXModemOnDrive,
	copyFileFromA,
	ensureSlideCpmOnDrive,
	ensureSlideComOnDrive,
	slideComUnavailableReason
} from './transferAvailability';
import {
	ensureRemoteCcpOnDrive,
	sendRemoteCcpViaSelectedTransferApplication,
	sendRemoteCcpPipCommand,
	sendRemoteCcpRaw,
	launchRemoteCcp
} from './remoteCcpBootstrap';
import { transferFileToDevice, sendFilesToDevice, sendFileManualXmodem } from './fileTransferSend';
import { deleteFileOnDevice } from './fileDelete';
import {
	hasFileOnDrive,
	transferFileFromDevice,
	receiveFilesFromDevice,
	receiveFileManualXmodem,
	scanDrives,
	getDirListing,
	scanDrivesAndFilesViaRemoteCcp,
	listFilesViaRemoteCcp
} from './fileTransferReceive';
import {
	flushDdtScanBuffer,
	resetDdtState,
	routeDdtResponse,
	endDdtSession,
	restartDdt,
	stepDdt,
	goDdt,
	debugAssemblyFile,
	debugRemoteFile
} from './ddtSession';

/** Filename Remote CCP is bootstrapped/looked up under - 8 chars, CP/M's limit ("REMOTECCP" doesn't fit). */
export const REMOTE_CCP_FILENAME = 'REMOTCCP.COM';
/** Command typed at the CCP to launch it - no ".COM": the CCP appends that itself when searching for a command. */
export const REMOTE_CCP_COMMAND = 'REMOTCCP';

export class SerialTerminal {
	readonly transferQueue = new TransferQueue();
	port: SerialPort | undefined;
	xmodem: XModem;
	private readonly log: vscode.OutputChannel;
	/** A CCP prompt: a drive letter, optionally followed by a 1-2 digit user-area number - CP/M 3/MP/M shows e.g. "A2>" or "B15>" for a non-zero user area, not just "A>". */
	private promptRegex = /[A-P]\d{0,2}>/;
	inputBuffer = '';
	private hiddenCommandInProgress = false;
	private lastDataTime = 0;
	private connectionGeneration = 0;
	/**
	 * Serializes withExclusiveAccess() calls against each other - it is
	 * itself just a busy flag/label around one `work()` call, not a mutex,
	 * so two calls issued while an earlier one is still running would
	 * otherwise both proceed to touch the wire at the same time (e.g. an
	 * auto-refresh on connect racing a refreshDrive() from a just-completed
	 * transfer), scrambling both operations' reads/writes together. Chaining
	 * onto this tail - the same pattern TransferQueue already uses for
	 * transfers specifically - makes every caller wait its turn instead.
	 */
	private exclusiveAccessTail: Promise<void> = Promise.resolve();
	/** Forces trace logging on regardless of the `enableSerialTrace` setting - used by runCommsTest. */
	private forceTrace = false;
	/* Forces all input to be converted to uppercase before sending to the device, regardless of what the user typed. */
	private forceCapitals = true;
	/** Best-known current CCP drive, tracked from the last "X>" prompt seen. */
	private currentDrive: string | undefined;
	/** True from the moment DDT is launched (debugAssemblyFile) until a CCP prompt reappears - see handleSerialData(). */
	ddtMode = false;
	/**
	 * Which DDT command a response is currently in flight for, or undefined
	 * if DDT is idle at its prompt with nothing outstanding. DDT_MODE has no
	 * free-typing (see stepDdt()/goDdt()) - every command DDT is ever sent
	 * comes from exactly one of a handful of known call sites, so this is
	 * always precisely known rather than inferred: 'launch' for the initial
	 * `DDT <name>.COM`, 'examine' for `X` (sent both to seed the initial
	 * register display and automatically after every G stop), 'step' for
	 * `T`, 'go' for `G` (with or without a start+breakpoint). See
	 * routeDdtResponse(), which is the only place this changes.
	 */
	ddtPending: 'launch' | 'examine' | 'step' | 'go' | undefined = undefined;
	/**
	 * The remaining not-yet-echoed-back tail of the command just sent to
	 * DDT (see beginDdtCommand()/launchDdt()) - unlike anything that might
	 * follow it, this part is never ambiguous no matter which command it
	 * is: it's a plain echo of bytes we ourselves just wrote, not the
	 * debugged program's output. routeDdtResponse() consumes it off the
	 * front of each incoming chunk (trusted, straight to the DEBUG panel)
	 * before applying isDdtResponseTrusted()'s logic to whatever's left.
	 */
	ddtPendingEcho = '';
	/** Unclassified tail of the in-flight command's response not yet resolved as matching DDT's own prompt shape or not - see routeDdtResponse(). */
	ddtScanBuffer = '';
	/**
	 * True once DDT's own prompt has actually been seen at least once.
	 * Exit-detection (a CCP prompt reappearing) is only armed after this -
	 * the very first bytes back after launching DDT are just the console's
	 * echo of the `DDT <NAME>.COM` command line itself, which (because it
	 * was typed at a normal CCP prompt) contains a bare "X>" too. Without
	 * this gate that echo alone reads as "back at the CCP" and ends the
	 * session before DDT has even printed its banner.
	 */
	ddtSeenPrompt = false;
	/** What launchDdt() was last called with - kept across a session ending (deliberately not cleared by resetDdtState()) so restartDdt() can relaunch the same target without the caller needing to remember it. */
	lastDdtLaunch: { remoteComName: string; drive: string } | undefined;
	/** "CP/M X.Y", learned from Remote CCP's startup version byte - undefined until first learned, reset on reconnect. */
	private cpmVersion: string | undefined;

	private _onData = new vscode.EventEmitter<string>();
	readonly onData = this._onData.event;

	private _onCpmVersionDetected = new vscode.EventEmitter<string>();
	readonly onCpmVersionDetected = this._onCpmVersionDetected.event;

	private _onRawData = new vscode.EventEmitter<{ generation: number; data: Buffer }>();
	/** Raw bytes as they arrive, unfiltered by `hiddenCommandInProgress` - used by XModem. */
	private readonly onRawData = this._onRawData.event;

	private _onError = new vscode.EventEmitter<string>();
	readonly onError = this._onError.event;

	private _onConnect = new vscode.EventEmitter<string>();
	readonly onConnect = this._onConnect.event;

	private _onDisconnect = new vscode.EventEmitter<void>();
	readonly onDisconnect = this._onDisconnect.event;

	private _onBusyChange = new vscode.EventEmitter<boolean>();
	readonly onBusyChange = this._onBusyChange.event;

	private _onActivity = new vscode.EventEmitter<string>();
	readonly onActivity = this._onActivity.event;

	/** DDT's own prompt/status output (matched by routeDdtResponse()), bound for the DEBUG panel rather than the main terminal. */
	private _onDebugData = new vscode.EventEmitter<string>();
	readonly onDebugData = this._onDebugData.event;

	private _onDdtModeChanged = new vscode.EventEmitter<boolean>();
	readonly onDdtModeChanged = this._onDdtModeChanged.event;

	/** Fires the parsed .lst matching the file under debug (see loadDdtListingFromPath()), or undefined if none was found/the session ended. */
	private _onDdtListingChanged = new vscode.EventEmitter<ListingLine[] | undefined>();
	readonly onDdtListingChanged = this._onDdtListingChanged.event;

	/** Fires once a DDT command's response is fully resolved and ddtPending has cleared - the DEBUG panel's cue that it may send the next one. See routeDdtResponse(). */
	private _onDdtReady = new vscode.EventEmitter<void>();
	readonly onDdtReady = this._onDdtReady.event;

	currentPort: string | undefined;

	constructor(readonly context: vscode.ExtensionContext) {
		this.xmodem = new XModem();
		this.log = vscode.window.createOutputChannel('CP/M IDE: Serial Trace');
	}

	get isOpen(): boolean {
		return this.port?.isOpen ?? false;
	}

	/** "CP/M X.Y" once learned from a Remote CCP session's startup byte, else undefined. */
	get detectedCpmVersion(): string | undefined {
		return this.cpmVersion;
	}

	/** Best-known current CCP drive, tracked from the last "X>" prompt seen - undefined until one's been seen. */
	get activeDrive(): string | undefined {
		return this.currentDrive;
	}

	/** Fires an activity-log message - the only access extracted modules (remoteCcpInstall.ts etc.) get to _onActivity, keeping the emitter itself private. */
	fireActivity(message: string): void {
		this._onActivity.fire(message);
	}

	/** Fires plain terminal output - the only access ddtSession.ts gets to _onData, keeping the emitter itself private. */
	fireData(text: string): void {
		this._onData.fire(text);
	}

	/** Fires DDT's own output, bound for the DEBUG panel - see ddtSession.ts's routeDdtResponse(). */
	fireDebugData(text: string): void {
		this._onDebugData.fire(text);
	}

	/** Fires whenever a DDT session starts or ends. */
	fireDdtModeChanged(active: boolean): void {
		this._onDdtModeChanged.fire(active);
	}

	/** Fires the parsed .lst matching the file under debug, or undefined if none was found/the session ended. */
	fireDdtListingChanged(lines: ListingLine[] | undefined): void {
		this._onDdtListingChanged.fire(lines);
	}

	/** Fires once a DDT command's response is fully resolved - the DEBUG panel's cue that it may send the next one. */
	fireDdtReady(): void {
		this._onDdtReady.fire();
	}

	traceEnabled(): boolean {
		return this.forceTrace || (vscode.workspace.getConfiguration('cpmIde').get<boolean>('enableSerialTrace') ?? false);
	}

	get isBusy(): boolean {
		return this.hiddenCommandInProgress;
	}

	async connect(
		portName?: string, baudRate?: number, dataBits?: number, stopBits?: number,
		parity?: string, flowControl?: string
	) {
		const settings = vscode.workspace.getConfiguration('cpmIde');
		// `||`, not `??`: an empty string (e.g. the webview's port dropdown
		// with nothing selected) must fall through to the saved setting too,
		// not be treated as a deliberately-chosen value.
		const resolvedPort = portName || settings.get<string>('serialPort') || 'COM1';
		const resolvedBaud = baudRate ?? settings.get<number>('baudRate') ?? 9600;
		const resolvedDataBits = dataBits ?? settings.get<number>('dataBits') ?? 8;
		const resolvedStopBits = stopBits ?? settings.get<number>('stopBits') ?? 1;
		const resolvedParity = parity || settings.get<string>('parity') || 'none';
		const resolvedFlowControl = flowControl || settings.get<string>('flowControl') || 'xonxoff';

		if (!resolvedPort) {
			throw new Error('No serial port selected. Choose a port and try again.');
		}

		if (this.port?.isOpen) {
			this.port.close();
		}

		// Invalidate any stale transfer/link state from an older connection.
		this.connectionGeneration++;
		this.cpmVersion = undefined;

		// Many hobbyist CP/M/Z80 boards use Xon/Xoff software flow control
		// since their UART receive buffers are tiny - without honoring it,
		// long responses (DIR, TYPE) stop dead partway through instead of
		// resuming once the device is ready for more.
		const xonxoff = resolvedFlowControl === 'xonxoff';
		const rtscts = resolvedFlowControl === 'rtscts';

		this.port = new SerialPort(resolvedPort, {
			baudRate: resolvedBaud,
			dataBits: resolvedDataBits,
			stopBits: resolvedStopBits,
			parity: resolvedParity as any,
			xon: xonxoff,
			xoff: xonxoff,
			xany: xonxoff,
			rtscts,
		} as any);

		// Deliberately paused-mode reading (not `.on('data', ...)`, which puts
		// the stream in flowing mode) - flowing mode is known to drop bytes
		// on the `serialport` package when reads and writes happen
		// concurrently, exactly what interactive typing does.
		this.port.on('readable', () => {
			let chunk: Buffer | string | null;
			// No encoding is ever set on the stream, so reads are always
			// Buffers - the string case is just the library's generic typing.
			while ((chunk = this.port!.read()) !== null) {
				this.handleSerialData(chunk as Buffer);
			}
		});
		this.port.on('error', (err: Error) => {
			this._onError.fire(err.message);
		});
		this.port.on('close', () => {
			this.currentPort = undefined;
			this._onDisconnect.fire();
		});
		this.port.on('open', () => {
			// The constructor's dtr/rts defaults (true) aren't always
			// reliably reaching the actual UART control lines on Windows -
			// assert them explicitly. Some boards check CTS (driven by our
			// RTS) before continuing multi-line output and abort gracefully
			// back to the prompt if it isn't asserted.
			this.port!.set({ dtr: true, rts: true }, (err) => {
				if (err) {
					this.log.appendLine(`Failed to assert DTR/RTS: ${err.message}`);
				}
			});
		});

		this.currentPort = resolvedPort;
		this._onConnect.fire(resolvedPort);
		this._onActivity.fire(`Connected to ${resolvedPort}`);
	}

	disconnect() {
		if (this.hiddenCommandInProgress) {
			this.hiddenCommandInProgress = false;
			this._onBusyChange.fire(false);
			this._onActivity.fire('Cancelled active serial task');
		}

		if (this.ddtMode) {
			flushDdtScanBuffer(this);
			resetDdtState(this);
			this.fireDdtModeChanged(false);
			// Leaves the DEBUG panel's listing/registers/output as they were -
			// see endDdtSession()'s comment on why that's left in place for
			// the user to review, which applies here too.
		}
		// A restart against a now-disconnected (or since-reopened, possibly
		// different) connection doesn't mean anything.
		this.lastDdtLaunch = undefined;

		// The "last known drive" doesn't survive a disconnect either - it's
		// meaningless for whatever connects next (a different port, a
		// power-cycled device defaulting back to A:, etc.), and leaving it
		// set is actively dangerous: selectDrive() treats a matching
		// currentDrive as "already there, nothing to send", so a stale value
		// could make it silently skip the real select on the new connection,
		// leaving operations writing to whatever drive the device actually
		// booted to instead of the one the software thinks is current.
		this.currentDrive = undefined;

		// Invalidate all existing serial links so stale transfer tasks cannot
		// continue writing into a newly-opened connection.
		this.connectionGeneration++;

		if (this.port?.isOpen) {
			this.port.close();
			this._onActivity.fire('Disconnected');
		}
	}

	async resetConnection(): Promise<void> {
		const wasOpen = this.port?.isOpen ?? false;
		if (!wasOpen) {
			this._onActivity.fire('Reset requested but serial port is not connected');
			return;
		}

		this._onActivity.fire('Resetting serial connection…');
		this.disconnect();
		await new Promise(resolve => setTimeout(resolve, 250));
		await this.connect();
		this._onActivity.fire('Serial connection reset complete');
	}

	dispose() {
		this.disconnect();
		this.log.dispose();
	}

	/**
	 * Sends interactive keystrokes typed by the user at the main terminal.
	 * Ignored while a background command (drive scan, DIR listing, file
	 * transfer) has exclusive control of the line - CP/M only has one
	 * console, so the two must never write to it at the same time. Not used
	 * for DDT commands - see stepDdt()/goDdt(), the only way those are ever
	 * sent, so this never needs to guess at what the user typed.
	 */
	sendData(data: string) {
		if (this.hiddenCommandInProgress) {
			return;
		}
		this.writeRaw(data);
	}

	writeRaw(data: string | Buffer) {
		if (this.port?.isOpen) {
			if (this.traceEnabled()) {
				const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
				this.log.appendLine(`[${new Date().toISOString()}] TX ${formatHexDump(buffer)}`);
			}
			this.port.write(data);
		}
	}

	/**
	 * Writes `data` one byte at a time, pausing `charDelayMs` after each -
	 * or the longer `lineDelayMs` instead whenever that byte is a line
	 * terminator ('\r' or '\n') - rather than writeRaw()'s single unbroken
	 * write. Gives a receiver that needs to actually process/buffer each
	 * line (e.g. PIP reading a raw binary stream from CON:/RDR: on a slow
	 * BIOS) enough time to keep up, at the cost of a much slower transfer.
	 * Used by streamRemoteCcpFileRaw() - the byte-pacing raw-PIP install
	 * path is already the least reliable of Remote CCP's install methods
	 * (see bootstrapRemoteCcp), so trading speed for a better shot at
	 * landing intact is the right tradeoff there specifically.
	 */
	async writeRawPaced(data: Buffer, charDelayMs = 3, lineDelayMs = 50): Promise<void> {
		for (const byte of data) {
			this.writeRaw(Buffer.from([byte]));
			const isLineEnd = byte === 0x0d || byte === 0x0a;
			await new Promise(resolve => setTimeout(resolve, isLineEnd ? lineDelayMs : charDelayMs));
		}
	}

	/**
	 * Runs `work` with sole ownership of the serial line, blocking interactive
	 * input for its duration so a background probe (drive scan, DIR listing,
	 * file transfer) can't interleave with - and corrupt - what the user is
	 * typing at the CP/M prompt. `label` is surfaced in the activity log.
	 */
	async withExclusiveAccess<T>(label: string, work: () => Promise<T>): Promise<T> {
		const run = async (): Promise<T> => {
			const driveBefore = this.currentDrive;
			const generation = this.connectionGeneration;
			this.hiddenCommandInProgress = true;
			this._onBusyChange.fire(true);
			this._onActivity.fire(label);
			try {
				return await work();
			} finally {
				// Restore the drive the user was on before this background
				// operation ran, so they land back where they were rather
				// than wherever the last scan/transfer happened to leave
				// the CCP - but only if the connection `work()` ran against
				// is still the one that's live. Attempting it against a
				// connection that's been reset/disconnected (or, worse,
				// reopened fresh under a new generation in the meantime)
				// would either throw again - masking whatever error
				// `work()` actually failed with - or send a leftover
				// "restore" command into a connection this operation was
				// never meant to touch.
				if (driveBefore && driveBefore !== this.currentDrive && generation === this.connectionGeneration) {
					await this.selectDrive(driveBefore);
					this._onActivity.fire(`Restored current drive to ${driveBefore}:`);
				}
				this.hiddenCommandInProgress = false;
				this._onBusyChange.fire(false);
				this._onActivity.fire('Ready');
			}
		};

		// Chain onto the tail rather than running immediately, so a call
		// issued while an earlier one is still in flight waits for it
		// instead of running concurrently against the same wire - see
		// exclusiveAccessTail's own comment.
		const resultPromise = this.exclusiveAccessTail.then(run, run);
		this.exclusiveAccessTail = resultPromise.then(() => undefined, () => undefined);
		return resultPromise;
	}

	/** @deprecated Use connect() */
	async openTerminal() {
		await this.connect();
	}

	private handleSerialData(data: Buffer) {
		if (this.traceEnabled()) {
			this.log.appendLine(`[${new Date().toISOString()}] RX ${formatHexDump(data)}`);
		}
		// One character per byte: device output isn't UTF-8, and decoding it as
		// such turns 8-bit characters (box drawing etc.) into U+FFFD.
		const text = data.toString('latin1');
		this.inputBuffer += text;
		this.lastDataTime = Date.now();
		this._onRawData.fire({ generation: this.connectionGeneration, data });

		// See promptRegex's comment re: CP/M 3/MP/M's optional user-area digit.
		const promptMatches = text.match(/[A-P]\d{0,2}>/g);
		if (promptMatches) {
			this.currentDrive = promptMatches[promptMatches.length - 1][0];
			if (this.ddtMode && this.ddtSeenPrompt) {
				// A normal CCP prompt reappearing (after DDT's own prompt has
				// genuinely been seen at least once - see ddtSeenPrompt) means
				// DDT (or the program it ran) has returned control to the CCP -
				// this chunk is regular (post-DDT) output, handled by the
				// branch below like any other. Covers both "quit DDT" and a
				// running program warm-booting straight past DDT to the CCP.
				flushDdtScanBuffer(this);
				resetDdtState(this);
				this.fireDdtModeChanged(false);
				// Leaves the DEBUG panel's listing/registers/output as they were -
				// see endDdtSession()'s comment on why that's left in place for
				// the user to review, which applies here too.
				this.fireActivity('DDT session ended');
			}
		}

		if (!this.hiddenCommandInProgress) {
			if (this.ddtMode) {
				routeDdtResponse(this, text);
			} else {
				this._onData.fire(text);
			}
		}
	}

	/**
	 * Facade handed to protocol implementations (XModem, Slide) so their
	 * reads go through this connection's single paused-mode reader instead
	 * of attaching a competing `port.on('data', ...)` listener of its own.
	 */
	getSerialLink(): SerialLink {
		const linkGeneration = this.connectionGeneration;
		return {
			write: (data: Buffer) => {
				if (linkGeneration !== this.connectionGeneration) {
					throw new ConnectionResetError();
				}
				this.writeRaw(data);
			},
			onData: (listener: (data: Buffer) => void) => this.onRawData((evt) => {
				if (evt.generation === linkGeneration) {
					listener(evt.data);
				}
			}),
			drain: () => new Promise<void>((resolve, reject) => {
				if (!this.port?.isOpen) {
					resolve();
					return;
				}
				this.port.drain((err) => (err ? reject(err) : resolve()));
			}),
			flush: () => new Promise<void>((resolve, reject) => {
				if (!this.port?.isOpen) {
					resolve();
					return;
				}
				this.port.flush((err) => (err ? reject(err) : resolve()));
			}),
			baudRate: () => this.port?.baudRate ?? 19200,
		};
	}

	/**
	 * Waits until no new serial data has arrived for `idleMs`, so a multi-line
	 * response (e.g. DIR output) has time to fully arrive instead of assuming
	 * it's done after one fixed delay. Throws ConnectionResetError as soon as
	 * a disconnect/reset happens mid-wait, instead of polling out the rest of
	 * `timeoutMs` against a connection that's gone - see the class it throws
	 * for why that matters.
	 */
	async waitForIdle(idleMs = 300, timeoutMs = 4000): Promise<void> {
		const generation = this.connectionGeneration;
		const start = Date.now();
		this.lastDataTime = Date.now();
		while (Date.now() - start < timeoutMs) {
			await new Promise(resolve => setTimeout(resolve, 50));
			if (generation !== this.connectionGeneration) {
				throw new ConnectionResetError();
			}
			if (Date.now() - this.lastDataTime >= idleMs) {
				return;
			}
		}
	}

	/**
	 * Polls the buffer captured since `sinceLength` for a "X>" prompt, up to
	 * `timeoutMs`. Selecting a drive can involve real disk I/O (mounting,
	 * seeking) that on some hardware takes seconds - a fixed "quiet for
	 * 300ms" heuristic sees the near-instant echo of the typed command,
	 * mistakes that gap for completion, and moves on while the real prompt is
	 * still on its way. Waiting for the prompt itself, rather than for
	 * silence, is the only way to tell "still working" from "actually done".
	 * Throws ConnectionResetError as soon as a disconnect/reset happens
	 * mid-wait - see waitForIdle().
	 */
	async waitForPrompt(sinceLength: number, timeoutMs = 5000): Promise<boolean> {
		const generation = this.connectionGeneration;
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (this.promptRegex.test(this.inputBuffer.slice(sinceLength))) {
				return true;
			}
			await new Promise(resolve => setTimeout(resolve, 50));
			if (generation !== this.connectionGeneration) {
				throw new ConnectionResetError();
			}
		}
		return this.promptRegex.test(this.inputBuffer.slice(sinceLength));
	}

	/**
	 * Selects `drive` and waits for its prompt to confirm the CCP has
	 * actually finished the switch. If no prompt shows up in time - e.g. the
	 * device is stuck showing an error for a drive that doesn't exist and
	 * waiting for a keypress to dismiss it - sends a bare CR to nudge it back
	 * to a known state so the next command sent isn't swallowed as that
	 * dismissal keystroke.
	 */
	async selectDrive(drive: string, timeoutMs = 5000): Promise<boolean> {
		if (this.currentDrive === drive) {
			// Some CCPs don't reliably re-print a fresh prompt when you
			// reselect the drive you're already on - reselecting anyway
			// just burns the full waitForPrompt timeout (seen firsthand:
			// 5s wasted per redundant check, cascading into further
			// unnecessary work in callers like ensure*OnDrive that retry
			// on a false "not found") for no benefit, since we already
			// know where the CCP is from the last real prompt seen.
			return true;
		}

		const start = this.inputBuffer.length;
		this.writeRaw(`${drive}:\r`);
		const found = await this.waitForPrompt(start, timeoutMs);
		if (!found) {
			this.writeRaw('\r');
			await this.waitForIdle(300, 1000);
		}
		return found;
	}

	/**
	 * Sends Ctrl-C to nudge the CCP back to a known idle prompt before a
	 * drive/file scan begins. Some CCPs treat Ctrl-C as "abort the current
	 * input line"; as the first character of a line, others do a full warm
	 * boot (reloading the CCP from disk) - either way this resyncs a
	 * console left mid-command or showing stale output from a previous
	 * session. Not seeing a prompt afterward isn't fatal: a device already
	 * sitting at a clean prompt has no reason to echo anything back for a
	 * bare Ctrl-C, and the scan proceeds regardless.
	 */
	async resyncConsole(): Promise<void> {
		const start = this.inputBuffer.length;
		this.writeRaw(Buffer.from([0x03]));
		await this.waitForPrompt(start, 5000);
	}

	async showConfiguration() {
		vscode.commands.executeCommand('cpmIde.serialTerminal.focus');
	}

	/** The CP/M program to use for auto transfers, captured once per transfer request rather than re-read when a queued item's turn comes - a later dropdown change can't retroactively alter an already-queued item's protocol. */
	getTransferApplication(): string {
		return vscode.workspace.getConfiguration('cpmIde').get<string>('transferApplication') || 'REMOTCCP.COM';
	}

	/** Uploads `localFilePath` to `drive` via the selected transfer application - see fileTransferSend.ts. */
	async transferFileToDevice(localFilePath: string, drive: string): Promise<boolean> {
		return transferFileToDevice(this, localFilePath, drive);
	}

	/** Uploads `filePaths` to `drive`, batching where the selected protocol supports it - see fileTransferSend.ts. */
	async sendFilesToDevice(filePaths: string[], drive: string): Promise<boolean> {
		return sendFilesToDevice(this, filePaths, drive);
	}

	/** Sends `localFilePath` over XMODEM without driving the CCP - see fileTransferSend.ts. */
	async sendFileManualXmodem(localFilePath: string): Promise<void> {
		return sendFileManualXmodem(this, localFilePath);
	}

	/** Manual escape hatch for ending a DDT session - see ddtSession.ts. */
	endDdtSession(): void {
		endDdtSession(this);
	}

	/** The DEBUG panel's Restart button - see ddtSession.ts. */
	async restartDdt(): Promise<boolean> {
		return restartDdt(this);
	}

	/** Sends DDT's `T` (single-step) command - see ddtSession.ts. */
	stepDdt(): void {
		stepDdt(this);
	}

	/** Sends DDT's `G` (go) command - see ddtSession.ts. */
	goDdt(bp1?: string, bp2?: string): void {
		goDdt(this, bp1, bp2);
	}

	/** "Debug Assembly" - see ddtSession.ts. */
	async debugAssemblyFile(comFilePath: string): Promise<boolean> {
		return debugAssemblyFile(this, comFilePath);
	}

	/** Debugs a file already on the device - see ddtSession.ts. */
	async debugRemoteFile(fileName: string, drive: string): Promise<boolean> {
		return debugRemoteFile(this, fileName, drive);
	}

	/** Confirms XMODEM.COM is present on `drive`, copying it from A: if needed - see transferAvailability.ts. Must be called from within `withExclusiveAccess`. */
	async ensureXModemOnDrive(drive: string): Promise<boolean> {
		return ensureXModemOnDrive(this, drive);
	}

	async copyFileFromA(source: string, drive: string, fileName: string): Promise<boolean> {
		return copyFileFromA(this, source, drive, fileName);
	}

	/** Confirms SLIDECPM.COM is present on `drive`, copying it from A: if needed - see transferAvailability.ts. */
	async ensureSlideCpmOnDrive(drive: string): Promise<boolean> {
		return ensureSlideCpmOnDrive(this, drive);
	}

	/** Confirms SLIDE.COM is present on A: - see transferAvailability.ts. */
	async ensureSlideComOnDrive(): Promise<boolean> {
		return ensureSlideComOnDrive(this);
	}

	/** Whether SLIDE.COM can be used right now (device type, baud rate) - see transferAvailability.ts. */
	slideComUnavailableReason(): string | undefined {
		return slideComUnavailableReason(this);
	}

	/** Confirms REMOTCCP.COM is present on `drive`, bootstrapping/copying it as needed - see remoteCcpBootstrap.ts. Must be called from within withExclusiveAccess. */
	async ensureRemoteCcpOnDrive(drive: string): Promise<boolean> {
		return ensureRemoteCcpOnDrive(this, drive);
	}

	/** The terminal's "Send REMOTCCP" action - see remoteCcpBootstrap.ts. */
	async sendRemoteCcpViaSelectedTransferApplication(): Promise<boolean> {
		return sendRemoteCcpViaSelectedTransferApplication(this);
	}

	/** The terminal's "Send PIP command" action - see remoteCcpBootstrap.ts. */
	async sendRemoteCcpPipCommand(): Promise<void> {
		return sendRemoteCcpPipCommand(this);
	}

	/** The terminal's "SEND RemotCCP" (raw) action - see remoteCcpBootstrap.ts. */
	async sendRemoteCcpRaw(): Promise<boolean> {
		return sendRemoteCcpRaw(this);
	}

	private async launchRemoteCcp(drive: string): Promise<RemoteCcpClient | undefined> {
		return launchRemoteCcp(this, drive);
	}

	recordCpmVersion(versionByte: number): void {
		const version = `CP/M ${(versionByte >> 4) & 0xf}.${versionByte & 0xf}`;
		if (version !== this.cpmVersion) {
			this.cpmVersion = version;
			this._onCpmVersionDetected.fire(version);
		}
	}

	/**
	 * Runs `work` against a live Remote CCP session on `drive`: launches it
	 * (bootstrapping/propagating REMOTCCP.COM as needed), runs `work`, then
	 * quits back to the CCP. Returns undefined - instead of throwing - if
	 * Remote CCP isn't available at all (REMOTCCP.COM couldn't be
	 * found/installed on `drive`); callers that reach this because the user
	 * explicitly chose REMOTCCP.COM as their transfer application surface
	 * that as an error rather than silently trying something else. Every
	 * call re-checks REMOTCCP.COM's presence fresh (no "already known
	 * unavailable" caching) - now that transfer protocol is an explicit
	 * per-transfer choice rather than an implicit try-then-fall-back chain,
	 * a stale negative from some earlier attempt (e.g. while a different
	 * protocol was selected) must not keep blocking this one; a failure
	 * partway through `work` itself still throws normally. Must be called
	 * from within withExclusiveAccess.
	 */
	async withRemoteCcp<T>(drive: string, work: (client: RemoteCcpClient) => Promise<T>): Promise<T | undefined> {
		const client = await this.launchRemoteCcp(drive);
		if (!client) {
			return undefined;
		}

		try {
			return await work(client);
		} finally {
			try {
				await client.quit();
			} catch (error) {
				// best-effort - withExclusiveAccess's drive-restore step
				// still gets the CCP back to a known prompt regardless.
			} finally {
				client.dispose();
			}
		}
	}

	/** Checks for a single file with a targeted `DIR <name>` - see fileTransferReceive.ts. */
	async hasFileOnDrive(drive: string, fileName: string): Promise<boolean> {
		return hasFileOnDrive(this, drive, fileName);
	}

	/** Deletes `fileName` on `drive` via the CCP's `ERA` command - see fileDelete.ts. */
	async deleteFileOnDevice(fileName: string, drive: string): Promise<boolean> {
		return deleteFileOnDevice(this, fileName, drive);
	}

	/** Downloads `fileName` from `drive` via the selected transfer application - see fileTransferReceive.ts. */
	async transferFileFromDevice(fileName: string, drive: string, expectedSizeBytes?: number, destDir?: string): Promise<boolean> {
		return transferFileFromDevice(this, fileName, drive, expectedSizeBytes, destDir);
	}

	/** Downloads multiple files, grouped/batched by drive - see fileTransferReceive.ts. */
	async receiveFilesFromDevice(files: { fileName: string; drive: string; sizeBytes?: number }[], destDir?: string): Promise<boolean> {
		return receiveFilesFromDevice(this, files, destDir);
	}

	/** Receives a file over XMODEM without driving the CCP - see fileTransferReceive.ts. */
	async receiveFileManualXmodem(savePath: string): Promise<boolean> {
		return receiveFileManualXmodem(this, savePath);
	}

	/** Probes drives A-P - see fileTransferReceive.ts. Must be called from within `withExclusiveAccess`. */
	async scanDrives(): Promise<string[]> {
		return scanDrives(this);
	}

	/** Must be called from within `withExclusiveAccess` - see scanDrives(). */
	async getDirListing(drive: string): Promise<string[]> {
		return getDirListing(this, drive);
	}

	/** Scans drives and lists each one's files through a single Remote CCP session - see fileTransferReceive.ts. */
	async scanDrivesAndFilesViaRemoteCcp(): Promise<Map<string, RemoteCcpFile[]> | undefined> {
		return scanDrivesAndFilesViaRemoteCcp(this);
	}

	/** Lists just `drive` through a single Remote CCP session - see fileTransferReceive.ts. */
	async listFilesViaRemoteCcp(drive: string): Promise<RemoteCcpFile[] | undefined> {
		return listFilesViaRemoteCcp(this, drive);
	}

	/**
	 * Sends a command and captures the complete raw response into the
	 * "CP/M IDE: Serial Trace" output channel as a hex dump, so a real
	 * exchange can be compared byte-for-byte against a known-good capture
	 * (e.g. from TeraTerm) instead of guessing at what was lost or altered.
	 */
	async runCommsTest(command = 'DIR\r'): Promise<{ receivedBytes: number; elapsedMs: number; response: string }> {
		if (!this.port?.isOpen) {
			throw new Error('Serial port not connected');
		}

		this.log.show(true);
		this.forceTrace = true;
		try {
			return await this.withExclusiveAccess(`Running comms test: ${JSON.stringify(command)}…`, async () => {
				this.log.appendLine('');
				this.log.appendLine(`===== COMMS TEST: sending ${JSON.stringify(command)} =====`);
				const start = this.inputBuffer.length;
				const startTime = Date.now();
				this.writeRaw(command);
				// Generous idle window: if the device has natural gaps between
				// lines (e.g. per-entry disk I/O) that are longer than a short
				// timeout, a tight window would misread "still working" as "done".
				await this.waitForIdle(3000, 20000);
				const response = this.inputBuffer.slice(start);
				const elapsedMs = Date.now() - startTime;
				this.log.appendLine(
					`===== COMMS TEST: received ${response.length} chars in ${elapsedMs}ms, ` +
					`idle-terminated (no new data for 3000ms) =====`
				);
				this._onActivity.fire(`Comms test: ${response.length} char(s) received in ${elapsedMs}ms`);
				return { receivedBytes: response.length, elapsedMs, response };
			});
		} finally {
			this.forceTrace = false;
		}
	}
}
