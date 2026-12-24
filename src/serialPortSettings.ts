import * as vscode from 'vscode';
import type { OpenOptions } from 'serialport';

/** Works out what to open: each value requested by the caller, else the saved cpmIde setting, else a default. */
export function resolvePortSettings(
	portName?: string, baudRate?: number, dataBits?: number, stopBits?: number,
	parity?: string, flowControl?: string
): { path: string; options: OpenOptions } {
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

	// Many hobbyist CP/M/Z80 boards use Xon/Xoff software flow control
	// since their UART receive buffers are tiny - without honoring it,
	// long responses (DIR, TYPE) stop dead partway through instead of
	// resuming once the device is ready for more.
	const xonxoff = resolvedFlowControl === 'xonxoff';
	const rtscts = resolvedFlowControl === 'rtscts';

	const options = {
		baudRate: resolvedBaud,
		dataBits: resolvedDataBits,
		stopBits: resolvedStopBits,
		parity: resolvedParity as any,
		xon: xonxoff,
		xoff: xonxoff,
		xany: xonxoff,
		rtscts,
	} as any;

	return { path: resolvedPort, options };
}
