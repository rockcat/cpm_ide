import * as vscode from 'vscode';

/** Configured CP/M hardware device type (cpmIde.deviceType) - drives device-specific transfer/protocol behavior. Standalone (no SerialTerminal dependency) so every module that needs it can import it without risking a circular import. */
export function getDeviceType(): string {
	return vscode.workspace.getConfiguration('cpmIde').get<string>('deviceType') ?? 'Generic';
}

/**
 * The drive Remote CCP is bootstrapped/looked up on before being propagated
 * to wherever a transfer actually needs it - A: for every device except
 * microBeast, which needs it on B: instead: microBeast's post-install
 * A:WRITE step can overwrite A:, which would destroy a copy left there
 * before it had a chance to propagate anywhere else. Pure (no
 * SerialTerminal dependency) - used by both remoteCcpInstall.ts and
 * remoteCcpBootstrap.ts, which otherwise have no reason to import from each
 * other.
 */
export function remoteCcpHomeDrive(): string {
	return getDeviceType() === 'microBeast' ? 'B' : 'A';
}
