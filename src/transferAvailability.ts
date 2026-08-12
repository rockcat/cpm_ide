import type { SerialTerminal } from './serialTerminal';
import { getDeviceType } from './deviceType';

/**
 * "Is XMODEM.COM/SLIDECPM.COM/SLIDE.COM present on this drive (copying it
 * there if needed and supported)" checks - see transferProtocol.ts, whose
 * xmodemProtocol/slideCpmProtocol/slideComProtocol delegate their
 * ensureOnDrive()/unavailableReason() here. Parallels
 * remoteCcpInstall.ts/remoteCcpBootstrap.ts's REMOTCCP.COM equivalents,
 * split out separately since REMOTCCP.COM's install story (five fallback
 * strategies, user-prompted bootstrap) is much richer than these three
 * simple presence/copy checks.
 */

/**
 * Confirms XMODEM.COM is present on `drive`, copying it from A: (the
 * conventional CP/M system drive) via PIP first if it's missing there.
 * Must be called from within `withExclusiveAccess`. Leaves `drive`
 * selected as the CCP's current drive.
 */
export async function ensureXModemOnDrive(terminal: SerialTerminal, drive: string): Promise<boolean> {
	let comReady = await terminal.hasFileOnDrive(drive, 'XMODEM.COM');

	if (!comReady) {
		if (drive === 'A') {
			terminal.fireActivity('XMODEM.COM was not detected in A: listing - trying transfer anyway');
			comReady = true;
		} else {
			terminal.fireActivity(`XMODEM.COM not found on ${drive}: - checking A: for a copy…`);
			if (!await terminal.hasFileOnDrive('A', 'XMODEM.COM')) {
				return false;
			}
			comReady = await copyFileFromA(terminal, 'A', drive, 'XMODEM.COM');
			if (!comReady) {
				return false;
			}
		}
	}

	// XMODEM.COM reads XMODEM.CFG from whichever drive is current when
	// it's launched - not always A:, even if that's where the "real"
	// config lives (e.g. the /X0 override selecting the console as the
	// transfer port). Without a matching copy here, it silently falls
	// back to its built-in default (RDR/PUN on many builds), which on
	// boards where that port isn't wired to anything fails with
	// "ABORT: Init timeout" instead of using the configured port.
	// Best-effort: a missing/failed copy just means the built-in
	// defaults apply, not a reason to abort the transfer.
	if (drive !== 'A' && !await terminal.hasFileOnDrive(drive, 'XMODEM.CFG') && await terminal.hasFileOnDrive('A', 'XMODEM.CFG')) {
		await copyFileFromA(terminal, 'A', drive, 'XMODEM.CFG');
	}

	return true;
}

export async function copyFileFromA(terminal: SerialTerminal, source: string, drive: string, fileName: string): Promise<boolean> {
	terminal.fireActivity(`Copying ${fileName} from ${source}: to ${drive}:…`);
	terminal.writeRaw(`PIP ${drive}:=${source}:${fileName}\r`);
	await terminal.waitForIdle(500, 8000);

	const copied = await terminal.hasFileOnDrive(drive, fileName);
	terminal.fireActivity(copied ? `${fileName} copied to ${drive}:` : `Failed to copy ${fileName} to ${drive}:`);
	return copied;
}

/**
 * Confirms SLIDECPM.COM is present on `drive`, copying it from A: via PIP
 * first if it's missing there - mirroring ensureXModemOnDrive's pattern
 * (minus XMODEM.CFG's config-copy step, which has no SLIDECPM.COM
 * equivalent). Must be called from within withExclusiveAccess.
 */
export async function ensureSlideCpmOnDrive(terminal: SerialTerminal, drive: string): Promise<boolean> {
	if (await terminal.hasFileOnDrive(drive, 'SLIDECPM.COM')) {
		return true;
	}
	if (drive === 'A') {
		return false;
	}
	if (!await terminal.hasFileOnDrive('A', 'SLIDECPM.COM')) {
		return false;
	}
	return await copyFileFromA(terminal, 'A', drive, 'SLIDECPM.COM');
}

/**
 * Confirms SLIDE.COM is present on A:. Unlike SLIDECPM.COM, it only ever
 * runs from A: on microBeast (never copied to/launched from another
 * drive), and there's no bootstrap/copy support for it either way - it's
 * a microBeast-specific program that's expected to already be on the
 * device, not something this codebase bundles or knows how to install.
 */
export async function ensureSlideComOnDrive(terminal: SerialTerminal): Promise<boolean> {
	return await terminal.hasFileOnDrive('A', 'SLIDE.COM');
}

/**
 * Checks whether SLIDE.COM can be used right now, returning a
 * human-readable reason it can't (to surface as an error) or undefined if
 * it's fine to proceed. SLIDE.COM is microBeast-only and only runs at
 * 19,200 baud - unlike the other transfer applications, its baud rate
 * isn't just a setting, it's a hard requirement of the program itself, so
 * this is checked against the serial port's actual current baud rather
 * than the cpmIde.baudRate setting (which could differ from what the port
 * was actually opened with).
 */
export function slideComUnavailableReason(terminal: SerialTerminal): string | undefined {
	const deviceType = getDeviceType();
	if (deviceType !== 'microBeast') {
		return 'SLIDE.COM is only available on microBeast devices - choose a different transfer application or switch cpmIde.deviceType to microBeast';
	}
	if (terminal.port?.baudRate !== 19200) {
		return 'SLIDE.COM only works at 19,200 baud - reconnect at 19,200 baud and try again';
	}
	return undefined;
}
