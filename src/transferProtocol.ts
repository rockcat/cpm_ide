import type { SerialTerminal } from './serialTerminal';

/**
 * One CP/M-side program capable of moving files over the serial link -
 * REMOTCCP.COM, XMODEM.COM, SLIDECPM.COM, SLIDE.COM today. `comFileName`
 * doubles as the cpmIde.transferApplication setting's value (see
 * package.json), so it's both this protocol's identity and the device-side
 * filename to look for.
 *
 * This only covers identity, availability, and how to launch the program -
 * the actual transfer calls (XModem.send/receive, slide-ts's sendFiles,
 * RemoteCcpClient's getFile/putFile) still live on SerialTerminal, invoked
 * by whichever protocol matched. Each protocol's ensureOnDrive()/
 * unavailableReason() just delegate to the matching (now-public)
 * SerialTerminal method rather than duplicating its logic - several of
 * those methods (ensureXModemOnDrive, ensureRemoteCcpOnDrive,
 * slideComUnavailableReason) are also called directly from REMOTCCP.COM's
 * own bootstrap-install flow, independent of this dispatch table.
 *
 * Adding a new protocol means adding one more object here (plus a case in
 * whichever of SerialTerminal's ensure/launch methods it needs - most of
 * that logic is protocol-specific enough that it isn't worth abstracting
 * further yet) and a new entry in package.json's transferApplication enum.
 */
export interface TransferProtocol {
	/** Device-side .COM filename - also the cpmIde.transferApplication value identifying this protocol. */
	readonly comFileName: string;

	/** Human-readable name for progress/error messages - same as comFileName for every protocol today, but kept distinct for protocols that might not want the raw filename in user-facing text. */
	readonly displayName: string;

	/** Whether this protocol's downloads (device -> PC) are implemented yet. */
	readonly supportsDownload: boolean;

	/** A reason this protocol can't be used right now (device type, baud rate, ...), or undefined if it's fine to proceed. Checked before ensureOnDrive(). */
	unavailableReason(terminal: SerialTerminal): string | undefined;

	/**
	 * Confirms the device-side program is present on `drive`, copying it
	 * from A: first if missing there and supported. Must be called from
	 * within withExclusiveAccess. Returns whether it's ready to launch.
	 */
	ensureOnDrive(terminal: SerialTerminal, drive: string): Promise<boolean>;

	/** Error text for when ensureOnDrive() returns false. */
	notFoundMessage(drive: string): string;

	/**
	 * The CCP command line (including the trailing \r) that launches this
	 * program for `direction` - the direction of the transfer from the
	 * extension's own point of view ('send' = PC -> device, so the
	 * device-side program must receive; 'receive' = device -> PC, so it
	 * must send). XMODEM.COM needs the target filename baked into this
	 * line; the others ignore it.
	 */
	launchCommand(direction: 'send' | 'receive', remoteFileName?: string): string;
}

export const remoteCcpProtocol: TransferProtocol = {
	comFileName: 'REMOTCCP.COM',
	displayName: 'REMOTCCP.COM',
	supportsDownload: true,

	unavailableReason: () => undefined,
	ensureOnDrive: (terminal, drive) => terminal.ensureRemoteCcpOnDrive(drive),
	notFoundMessage: (drive) => `REMOTCCP.COM not found on drive ${drive}:`,

	// Not used in practice - REMOTCCP.COM's launch/session lifecycle (startup
	// byte wait, staying resident across multiple files, quit()) is richer
	// than a single command line and stays in launchRemoteCcp()/
	// withRemoteCcp(), which dispatch to it directly rather than going
	// through this method. Included for interface completeness.
	launchCommand: () => 'REMOTCCP.COM\r'
};

export const xmodemProtocol: TransferProtocol = {
	comFileName: 'XMODEM.COM',
	displayName: 'XMODEM.COM',
	supportsDownload: true,

	unavailableReason: () => undefined,
	ensureOnDrive: (terminal, drive) => terminal.ensureXModemOnDrive(drive),
	notFoundMessage: (drive) => `XMODEM.COM not found on drive ${drive}: and no copy available on A: - install it on the device first`,

	// /F (skip the overwrite prompt) is deliberately omitted - see
	// SerialTerminal's sendOneFileVia comment. /X0 forces the transfer
	// through CON: instead of XMODEM.COM's default RDR:/PUN:.
	launchCommand: (direction, remoteFileName) => `XMODEM ${remoteFileName} /${direction === 'send' ? 'R' : 'S'} /X0\r`
};

export const slideCpmProtocol: TransferProtocol = {
	comFileName: 'SLIDECPM.COM',
	displayName: 'SLIDECPM.COM',
	supportsDownload: false,

	unavailableReason: () => undefined,
	ensureOnDrive: (terminal, drive) => terminal.ensureSlideCpmOnDrive(drive),
	notFoundMessage: (drive) => `SLIDECPM.COM not found on drive ${drive}: and no copy available on A: - install it on the device first`,
	launchCommand: () => 'SLIDECPM\r'
};

export const slideComProtocol: TransferProtocol = {
	comFileName: 'SLIDE.COM',
	displayName: 'SLIDE.COM',
	supportsDownload: false,

	unavailableReason: (terminal) => terminal.slideComUnavailableReason(),
	// SLIDE.COM only ever runs from A: - never copied to/launched from
	// another drive, and there's no bootstrap/copy support for it either
	// way (see SerialTerminal.ensureSlideComOnDrive's own comment).
	ensureOnDrive: (terminal) => terminal.ensureSlideComOnDrive(),
	notFoundMessage: () => `SLIDE.COM not found on A: - it must already be installed on the device`,
	// Launched via an explicit "A:SLIDE" so the CCP finds it there
	// regardless of which drive is current.
	launchCommand: () => 'A:SLIDE\r'
};

/** Every known protocol, in the order offered/tried by default. */
export const TRANSFER_PROTOCOLS: readonly TransferProtocol[] = [
	remoteCcpProtocol,
	xmodemProtocol,
	slideCpmProtocol,
	slideComProtocol
];

/** Resolves a cpmIde.transferApplication value to its protocol, falling back to REMOTCCP.COM for an unrecognized one - matching SerialTerminal.getTransferApplication()'s own default. */
export function getTransferProtocol(comFileName: string): TransferProtocol {
	return TRANSFER_PROTOCOLS.find((p) => p.comFileName === comFileName) ?? remoteCcpProtocol;
}
