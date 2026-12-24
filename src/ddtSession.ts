import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { SerialTerminal } from './serialTerminal';
import type { SerialConnection } from './serialConnection';
import { parseListingFile } from './listingFile';

/**
 * True while the in-flight DDT command (see ddtPending) is guaranteed to
 * produce only DDT's own text - false only for 'go'. The launch banner
 * and X don't run any target code, so nothing else could be producing
 * output; T executes exactly one instruction and always finishes with
 * its own register dump - even when that one instruction is a CALL, a
 * single step only steps *into* it (pushes the return address, lands on
 * the callee's first instruction) rather than running the callee to
 * completion, so it can't produce real program output either. Only G
 * can run an unbounded amount of the debugged program's own code, so
 * only its response is treated as untrusted (the debugged program's own
 * until proven otherwise). See routeDdtResponse().
 */
function isDdtResponseTrusted(terminal: SerialConnection): boolean {
	return terminal.ddtPending !== 'go';
}

/**
 * Emits any content still held in ddtScanBuffer to the main terminal
 * before a DDT session's tracking state is cleared - but only if it was
 * withheld from an untrusted (T/G) response; a trusted response's bytes
 * are already streamed to the DEBUG panel live as they arrive (see
 * routeDdtResponse()), so what's left in ddtScanBuffer at that point is
 * just pattern-matching bookkeeping, not unshown content. For an
 * untrusted response, routeDdtResponse() can legitimately be sitting on up
 * to a few characters that still might be the start of a DDT prompt - if
 * the session ends before that resolves one way or the other (a real CCP
 * prompt shows up instead, or the user manually ends the session), those
 * characters were never actually a DDT prompt after all, so they belong
 * in the main terminal rather than being silently discarded by
 * resetDdtState().
 */
export function flushDdtScanBuffer(terminal: SerialConnection): void {
	if (terminal.ddtScanBuffer && !isDdtResponseTrusted(terminal)) {
		terminal.fireData(terminal.ddtScanBuffer);
	}
}

/** Clears all DDT session tracking fields - shared by every place a DDT session ends (CCP prompt reappearing, disconnect, or the manual endDdtSession()). Callers fire onDdtModeChanged/onDdtListingChanged themselves afterward, and should call flushDdtScanBuffer() first if any pending program output should be preserved. */
export function resetDdtState(terminal: SerialConnection): void {
	terminal.ddtMode = false;
	terminal.ddtPending = undefined;
	terminal.ddtScanBuffer = '';
	terminal.ddtSeenPrompt = false;
	terminal.ddtPendingEcho = '';
}

/**
 * Manual escape hatch for ending a DDT session that isn't returning to
 * the CCP prompt on its own (see handleSerialData()'s normal
 * exit-detection) - sends Ctrl-C in case DDT or the program under it is
 * still reading the console, then unconditionally resets ddtMode state
 * so SerialTerminal doesn't keep thinking a session it can no longer
 * show output for is still active. Deliberately leaves the DEBUG panel's
 * listing/registers/output alone (no onDdtListingChanged fire here) -
 * the panel stays open showing the session's final state so the user
 * can review what happened.
 */
export function endDdtSession(terminal: SerialTerminal): void {
	if (!terminal.ddtMode) {
		return;
	}
	flushDdtScanBuffer(terminal);
	resetDdtState(terminal);
	terminal.fireDdtModeChanged(false);
	terminal.fireActivity('DDT session ended (manual)');
	terminal.sendData('\x03');
}

/**
 * The DEBUG panel's Restart button: sends Ctrl-C (same as
 * endDdtSession(), in case DDT or the program under it is stuck or
 * still running) and relaunches DDT against the same file+drive as the
 * session that's active now, or was last ended - lastDdtLaunch persists
 * across a session ending, unlike the rest of the DDT tracking state.
 * No-op if DDT has never been launched this connection.
 */
export async function restartDdt(terminal: SerialTerminal): Promise<boolean> {
	if (!terminal.lastDdtLaunch) {
		return false;
	}
	if (terminal.ddtMode) {
		endDdtSession(terminal);
	}
	const { remoteComName, drive } = terminal.lastDdtLaunch;
	return launchDdt(terminal, remoteComName, drive);
}

/**
 * Longest suffix of `buffer` that could still grow into a full DDT
 * prompt match ("\r\n-" or "*XXXX\r\n-") given more incoming bytes -
 * e.g. "\r" or "\r\n", or "*", "*3", "*3F", "*3F0", "*3F09", "*3F09\r",
 * "*3F09\r\n". Anything before this suffix can never become part of a
 * match no matter what arrives next, so it's safe for routeDdtResponse() to
 * flush immediately rather than waiting for the buffer to reach some
 * fixed size - which is what let short output (a handful of bytes) sit
 * unflushed indefinitely before this existed.
 */
function ddtPromptPartialTailLength(buffer: string): number {
	const isPartialPrefix = (s: string) =>
		/^\r\n?$/.test(s) || /^\*[0-9A-F]{0,4}\r?\n?$/.test(s);
	const maxLen = Math.min(buffer.length, 7); // "*XXXX\r\n" - longest possible partial (the 8th char completes a full match, caught separately)
	for (let len = maxLen; len > 0; len--) {
		if (isPartialPrefix(buffer.slice(buffer.length - len))) {
			return len;
		}
	}
	return 0;
}

/**
 * Sends one of DDT's own commands and marks its response as in flight -
 * the only way anything is ever sent to DDT (see the DDT_MODE note on
 * ddtPending: there is no free-typing). `kind` records which command
 * this is, so routeDdtResponse() knows both how to treat the response
 * (see isDdtResponseTrusted()) and what to do once it's complete.
 */
function beginDdtCommand(terminal: SerialConnection, command: string, kind: 'examine' | 'step' | 'go'): void {
	terminal.ddtPending = kind;
	terminal.ddtScanBuffer = '';
	terminal.ddtPendingEcho = command;
	terminal.writeRaw(command);
}

/** Sends DDT's `T` (single-step one instruction) command. A no-op if a DDT session isn't active or another command's response hasn't resolved yet - the DEBUG panel already keeps Step/Step Over/Go disabled for that window, this is just the same invariant enforced at the source. */
export function stepDdt(terminal: SerialTerminal): void {
	if (!terminal.ddtMode || terminal.ddtPending) {
		return;
	}
	beginDdtCommand(terminal, 'T\r', 'step');
}

/**
 * Sends DDT's `G` (go) command - runs from the current PC, stopping at
 * whichever of `bp1`/`bp2` are given, using DDT's own `G,bp1,bp2`
 * breakpoint syntax (either, both, or neither may be given - a bare `G`
 * runs unconditionally). Used both for the DEBUG panel's own Go button
 * (which passes its two user-set breakpoints) and Step Over (which
 * passes the address right after a CALL as bp1, to run it to completion
 * instead of stepping into it - see debug.js's btn-step-over handler).
 * Same no-op guard as stepDdt().
 */
export function goDdt(terminal: SerialTerminal, bp1?: string, bp2?: string): void {
	if (!terminal.ddtMode || terminal.ddtPending) {
		return;
	}
	const breakpoints = [bp1, bp2].filter((bp): bp is string => !!bp);
	const command = (breakpoints.length ? `G,${breakpoints.join(',')}` : 'G') + '\r';
	beginDdtCommand(terminal, command, 'go');
}

/**
 * Routes incoming serial data while a DDT session is active. Every byte
 * arriving here is in reply to a command *we* chose (ddtPending is
 * always exactly which one - see the DDT_MODE note on that field), so
 * there's always a definite answer to "is this still DDT replying to
 * the last thing sent, or has something else's output started" -
 * isDdtResponseTrusted() (true for the launch banner, X, and T, none of
 * which run an unbounded amount of target code, so everything received
 * is unambiguously DDT's own and streams to the DEBUG panel live as it
 * arrives; false only for G, which can run an arbitrary amount of the
 * debugged program's own code and so might produce real, unpredictable
 * output, so incoming text defaults to the main terminal and only a
 * recognized DDT prompt shape is pulled out for the DEBUG panel - see
 * ddtPromptPartialTailLength()).
 *
 * Either way, once DDT's own prompt shape ("*addr\r\n-" or a bare
 * "\r\n-") is found in the accumulated response, it's complete:
 * ddtSeenPrompt arms the CCP-prompt exit-detection above, and either
 * another command is chased automatically, or the DEBUG panel is told
 * the session is ready for the next button press. The launch banner,
 * every G stop, AND every T step are all followed by an auto-X - only
 * X's own response reliably pairs the true current PC with its
 * disassembly. A T's own response reprints the *previous* register/
 * disasm state (whatever was already known/displayed before this step)
 * and only appends a trailing "*nnnn" - with no disassembly of its own -
 * for where execution actually landed; treating that as "good enough"
 * left the DEBUG panel's registers/listing, and Step Over's own
 * decision of whether the *next* instruction is a CALL, all one step
 * stale until whatever ran next happened to correct it - e.g. Step Over
 * re-issuing a G at an address DDT had already stepped past, running
 * that CALL a second time. Only 'examine' (X) itself is exempt, since
 * chasing an X after an X would loop forever.
 *
 * If nothing is pending at all (ddtPending undefined - DDT and the
 * device should both be idle), there's no in-flight command this could
 * be a response to, so it isn't guessed at: it goes straight to the
 * main terminal like any other unclassified data.
 *
 * Before any of that: whatever's still left in ddtPendingEcho - the
 * echo of the command we just sent - is consumed first, unconditionally
 * trusted regardless of isDdtResponseTrusted() (even a G's echo is 100%
 * known, it's not the debugged program's output). Without this, a
 * G's own echo - arriving before DDT or the program has said anything
 * back - would fall through to the untrusted-by-default handling below
 * and land in the main terminal.
 */
export function routeDdtResponse(terminal: SerialConnection, text: string): void {
	if (!terminal.ddtPending) {
		terminal.fireData(text);
		return;
	}

	if (terminal.ddtPendingEcho) {
		const consumeLen = Math.min(text.length, terminal.ddtPendingEcho.length);
		terminal.fireDebugData(text.slice(0, consumeLen));
		terminal.ddtPendingEcho = terminal.ddtPendingEcho.slice(consumeLen);
		text = text.slice(consumeLen);

		// DDT prints its own "\r\n" immediately once it's read the command
		// line back (the same convention the CCP itself uses before
		// running a program), right after the character-echo of our sent
		// command - not something we sent ourselves, but still preamble
		// rather than real content. Left unconsumed, this fell through to
		// the trusted/untrusted classification below same as anything
		// else: for a trusted response (T/X/launch) that's harmless
		// (everything goes to the DEBUG panel regardless), but for an
		// untrusted one (G) it was wrongly counted as part of "whatever
		// the debugged program printed before DDT's prompt reappeared" -
		// e.g. text like "04,0107\r\r\nH*0107\r\n-" (echo of "04,0107\r"
		// followed by DDT's own "\r\n", then the program's real "H",
		// then DDT's stop prompt) left a stray "\r\n" glued onto the
		// front of "H" in the main terminal, showing up as a spurious
		// blank line ahead of every character the program printed.
		if (!terminal.ddtPendingEcho && text.startsWith('\r\n')) {
			terminal.fireDebugData('\r\n');
			text = text.slice(2);
		}

		if (!text) {
			return;
		}
	}

	const DDT_PROMPT_PATTERN = /(\*[0-9A-F]{4}\r\n-)|(\r\n-)/m;
	const trusted = isDdtResponseTrusted(terminal);

	if (trusted) {
		terminal.fireDebugData(text);
	}
	terminal.ddtScanBuffer += text;

	const match = DDT_PROMPT_PATTERN.exec(terminal.ddtScanBuffer);
	if (match) {
		terminal.ddtSeenPrompt = true;
		if (!trusted) {
			const beforeMatch = terminal.ddtScanBuffer.slice(0, match.index);
			const fromMatchOnward = terminal.ddtScanBuffer.slice(match.index);
			if (beforeMatch) {
				terminal.fireData(beforeMatch);
			}
			// The matched prompt itself, plus anything already buffered
			// right after it in this same chunk, is DDT's own output.
			terminal.fireDebugData(fromMatchOnward);
		}
		const completedKind = terminal.ddtPending;
		terminal.ddtScanBuffer = '';
		terminal.ddtPending = undefined;

		if (completedKind === 'examine') {
			terminal.fireDdtReady();
		} else {
			beginDdtCommand(terminal, 'X\r', 'examine');
		}
		return;
	}

	if (trusted) {
		// Nothing to flush anywhere - already streamed above. Just cap
		// how much of the (already-shown) banner/dump text this keeps
		// around for pattern-matching purposes.
		if (terminal.ddtScanBuffer.length > 8) {
			terminal.ddtScanBuffer = terminal.ddtScanBuffer.slice(-8);
		}
		return;
	}

	const keepLen = ddtPromptPartialTailLength(terminal.ddtScanBuffer);
	if (terminal.ddtScanBuffer.length > keepLen) {
		const flushLen = terminal.ddtScanBuffer.length - keepLen;
		terminal.fireData(terminal.ddtScanBuffer.slice(0, flushLen));
		terminal.ddtScanBuffer = terminal.ddtScanBuffer.slice(flushLen);
	}
}

/**
 * "Debug Assembly": ensures DDT.COM is on the current drive, sends
 * `comFilePath` (a freshly-assembled local .com) to that same drive,
 * then launches DDT against it. Use debugRemoteFile() instead for a
 * file that's already on the device - no local file, nothing to build
 * or transfer.
 */
export async function debugAssemblyFile(terminal: SerialTerminal, comFilePath: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}

	const drive = terminal.activeDrive;
	if (!drive) {
		vscode.window.showErrorMessage(
			'Current CP/M drive is not known yet - let the terminal settle on a prompt first, then retry'
		);
		return false;
	}

	if (!await ensureDdtOnDrive(terminal, drive)) {
		return false;
	}

	if (!await terminal.transferFileToDevice(comFilePath, drive)) {
		return false;
	}

	loadDdtListingFromPath(
		terminal,
		path.join(path.dirname(comFilePath), path.parse(comFilePath).name + '.lst')
	);
	return launchDdt(terminal, path.basename(comFilePath).toUpperCase(), drive);
}

/**
 * Debugs a file already on the device - no build, no transfer, just
 * ensures DDT.COM is present (same as debugAssemblyFile) and launches
 * DDT directly against `fileName` on `drive`.
 */
export async function debugRemoteFile(terminal: SerialTerminal, fileName: string, drive: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}

	if (!await ensureDdtOnDrive(terminal, drive)) {
		return false;
	}

	loadDdtListingForRemoteFile(terminal, fileName);
	return launchDdt(terminal, fileName.toUpperCase(), drive);
}

/**
 * There's no local copy of a remote-only debug target, so the matching
 * .lst (if any) is looked up by name in the workspace root instead of
 * next to a known local .com path - see loadDdtListingFromPath().
 */
function loadDdtListingForRemoteFile(terminal: SerialTerminal, fileName: string): void {
	const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
	if (!workspaceFolder) {
		terminal.fireDdtListingChanged(undefined);
		return;
	}
	const baseName = path.parse(fileName).name;
	loadDdtListingFromPath(terminal, path.join(workspaceFolder.uri.fsPath, baseName + '.lst'));
}

/**
 * Loads and parses the .lst matching the file under debug, if one exists
 * at `lstPath`, and fires onDdtListingChanged with the result (or
 * undefined if there's no listing to show) - the DEBUG panel uses this
 * to display source context around the current PC alongside the
 * registers. Best-effort: a missing or unparseable listing just means no
 * source view, not a failed debug launch.
 */
function loadDdtListingFromPath(terminal: SerialTerminal, lstPath: string): void {
	if (!fs.existsSync(lstPath)) {
		terminal.fireDdtListingChanged(undefined);
		return;
	}
	try {
		const lines = parseListingFile(fs.readFileSync(lstPath, 'utf8'));
		terminal.fireActivity(`Loaded listing ${path.basename(lstPath)} (${lines.length} addressed line(s))`);
		terminal.fireDdtListingChanged(lines);
	} catch {
		terminal.fireDdtListingChanged(undefined);
	}
}

/**
 * Confirms DDT.COM is present on `drive`, copying the bundled
 * remote/DDT.COM there if missing - not something any device already
 * has, unlike REMOTCCP.COM/XMODEM.COM/SLIDECPM.COM which the
 * ensure*OnDrive helpers can copy device-to-device via A:.
 */
async function ensureDdtOnDrive(terminal: SerialTerminal, drive: string): Promise<boolean> {
	const ddtLocalPath = terminal.context.asAbsolutePath(path.join('remote', 'DDT.COM'));
	if (!fs.existsSync(ddtLocalPath)) {
		vscode.window.showErrorMessage('Bundled DDT.COM not found - reinstall the extension');
		return false;
	}

	const hasDdt = await terminal.withExclusiveAccess(
		`Checking for DDT.COM on ${drive}:…`,
		() => terminal.hasFileOnDrive(drive, 'DDT.COM')
	);
	if (hasDdt) {
		return true;
	}
	return terminal.transferFileToDevice(ddtLocalPath, drive);
}

/**
 * Types `DDT <remoteComName>` at the CCP and enters DDT_MODE. DDT is
 * interactive - this only launches it and returns; the user drives it
 * from there through the DEBUG panel/terminal keystroke path, the same
 * as typing any other command. Must be called with `drive` already
 * selected as the CCP's current drive (both callers' preceding steps -
 * a transfer, or ensureDdtOnDrive's own DIR check - already leave it
 * there, so reselecting here would just be a pointless multi-second
 * round trip standing between "DDT launched" and control actually
 * returning to the user).
 */
async function launchDdt(terminal: SerialTerminal, remoteComName: string, drive: string): Promise<boolean> {
	terminal.lastDdtLaunch = { remoteComName, drive };
	const command = `DDT ${remoteComName}\r`;
	await terminal.withExclusiveAccess(`Launching DDT ${remoteComName}…`, async () => {
		terminal.writeRaw(command);
	});

	terminal.ddtMode = true;
	terminal.ddtSeenPrompt = false;
	terminal.ddtScanBuffer = '';
	terminal.ddtPendingEcho = command;
	// The launch banner ends without ever reporting registers - treating
	// it as a 'launch'-kind response (same as any other DDT command, via
	// routeDdtResponse()) means the moment it completes, the SAME auto-X
	// logic used after every G stop fires here too, seeding the DEBUG
	// panel's register/listing display instead of leaving it blank
	// until the user's first Step/Go.
	terminal.ddtPending = 'launch';
	terminal.fireDdtModeChanged(true);
	terminal.fireActivity(`Launched DDT ${remoteComName} on ${drive}: - continue in the DEBUG panel`);

	return true;
}
