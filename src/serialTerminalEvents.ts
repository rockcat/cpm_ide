import * as vscode from 'vscode';
import { ListingLine } from './listingFile';

/** Everything a serial terminal announces to the rest of the extension, plus the fire*() methods the extracted modules use. */
export class SerialTerminalEvents {
	protected readonly _onData = new vscode.EventEmitter<string>();
	readonly onData = this._onData.event;

	protected readonly _onCpmVersionDetected = new vscode.EventEmitter<string>();
	readonly onCpmVersionDetected = this._onCpmVersionDetected.event;

	protected readonly _onError = new vscode.EventEmitter<string>();
	readonly onError = this._onError.event;

	protected readonly _onConnect = new vscode.EventEmitter<string>();
	readonly onConnect = this._onConnect.event;

	protected readonly _onDisconnect = new vscode.EventEmitter<void>();
	readonly onDisconnect = this._onDisconnect.event;

	protected readonly _onBusyChange = new vscode.EventEmitter<boolean>();
	readonly onBusyChange = this._onBusyChange.event;

	protected readonly _onActivity = new vscode.EventEmitter<string>();
	readonly onActivity = this._onActivity.event;

	/** DDT's own prompt/status output (matched by routeDdtResponse()), bound for the DEBUG panel rather than the main terminal. */
	protected readonly _onDebugData = new vscode.EventEmitter<string>();
	readonly onDebugData = this._onDebugData.event;

	protected readonly _onDdtModeChanged = new vscode.EventEmitter<boolean>();
	readonly onDdtModeChanged = this._onDdtModeChanged.event;

	/** Fires the parsed .lst matching the file under debug (see loadDdtListingFromPath()), or undefined if none was found/the session ended. */
	protected readonly _onDdtListingChanged = new vscode.EventEmitter<ListingLine[] | undefined>();
	readonly onDdtListingChanged = this._onDdtListingChanged.event;

	/** Fires once a DDT command's response is fully resolved and ddtPending has cleared - the DEBUG panel's cue that it may send the next one. See routeDdtResponse(). */
	protected readonly _onDdtReady = new vscode.EventEmitter<void>();
	readonly onDdtReady = this._onDdtReady.event;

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
}
