import * as vscode from 'vscode';
import * as path from 'path';
import type { SerialTerminal } from './serialTerminal';
import { CpmFileExplorer, CpmDriveItem, CpmFileItem } from './fileExplorer';
import { LocalFileExplorer, LocalFileSystemItem } from './localFileExplorer';
import { resolveTargetDrive } from './transferPrompts';

// VS Code's own convention for a tree view's drag payload - each side's
// dragMimeTypes/dropMimeTypes just need to agree on these strings, they
// don't need to be declared anywhere in package.json for an in-process,
// same-extension drag like this one.
const CPM_TREE_MIME = 'application/vnd.code.tree.cpmfilesexplorer';
const LOCAL_TREE_MIME = 'application/vnd.code.tree.cpmlocalfilesexplorer';

/**
 * The CP/M tree only has two levels - a drive is the closest thing it has
 * to a folder. Dropping directly on a file targets that file's drive;
 * dropping on a drive targets the drive itself; dropping on empty space
 * below the tree (no target at all) leaves the caller to fall back to
 * resolveTargetDrive()'s prompt.
 *
 * Reads the drive from `target.id` (CpmDriveItem/CpmFileItem's constructors
 * set it to `drive` / `drive:fileName` - see their comments) rather than
 * `target.drive` directly. For a drop landing on a different tree view than
 * the one the drag started in, VS Code resolves `target` by looking up
 * whichever element its own drag/drop item-handle scheme currently maps to
 * - without an explicit id that handle is derived from each element's
 * position+label, recomputed fresh on every getChildren() call, and could
 * resolve to a stale or mismatched element after the tree had refreshed
 * between renders. The id is the part of that handle scheme this code
 * controls directly, so parsing it is the reliable path; `target.drive`
 * would only be correct if `target` really is the live instance it looks
 * like.
 */
function cpmDropTargetDrive(target: CpmDriveItem | CpmFileItem | undefined): string | undefined {
	return target?.id?.split(':')[0];
}

/**
 * Dropping directly on a folder targets that folder; dropping on a file
 * targets the folder it's in; dropping on empty space below the tree (no
 * target at all) targets the workspace root, matching the tree's own
 * top-level listing.
 */
function localDropTargetDir(target: LocalFileSystemItem | undefined): string | undefined {
	const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!target?.resourceUri) {
		return workspaceRoot;
	}
	return target.isDirectory ? target.resourceUri.fsPath : path.dirname(target.resourceUri.fsPath);
}

/**
 * A brief pause before showing a confirmation dialog right after a drop.
 * VS Code's own drag session hasn't necessarily finished tearing down by
 * the time handleDrop() runs - a modal shown synchronously in that window
 * can be silently swallowed (never actually rendered) instead of shown.
 * Yielding one tick first reliably lets the drag session finish tearing
 * down before the dialog is requested.
 */
function afterDropSettles(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0));
}

/**
 * What the drag-and-drop controllers need from activate()'s module-level
 * state - passed as getters (rather than plain values captured once)
 * because cpmFileExplorer/localFileExplorer in particular aren't assigned
 * yet at the point these controllers are constructed (createCpmFilesDragAndDrop
 * runs before localFileExplorer exists) - only by the time a drop actually
 * happens, long after activate() has finished, is everything guaranteed set.
 */
export interface DragAndDropDeps {
	getSerialTerminal(): SerialTerminal | undefined;
	getCpmFileExplorer(): CpmFileExplorer | undefined;
	getLocalFileExplorer(): LocalFileExplorer | undefined;
}

/**
 * Drag source for the CP/M Files tree, drop target for files dragged in
 * from the Local Files tree (upload) - see createLocalFilesDragAndDrop for
 * the reverse direction.
 */
export function createCpmFilesDragAndDrop(deps: DragAndDropDeps): vscode.TreeDragAndDropController<CpmDriveItem | CpmFileItem> {
	return {
		dragMimeTypes: [CPM_TREE_MIME],
		dropMimeTypes: [LOCAL_TREE_MIME],

		handleDrag(source, dataTransfer) {
			// vscode auto drags between the two trees, so we can just pass the source items as-is.
		},

		async handleDrop(target, dataTransfer) {
			const serialTerminal = deps.getSerialTerminal();
			const item = dataTransfer.get(LOCAL_TREE_MIME);
			if (!item || !serialTerminal) {
				console.log(`CP/M IDE: Local->CP/M drop ignored (${!item ? 'no LOCAL_TREE_MIME payload' : 'no active connection'})`);
				return;
			}

			// Dragging between two different tree views round-trips the payload
			// through VS Code's own JSON serialization (unlike a drag within a
			// single tree, where DataTransferItem.value stays the live object) -
			// so this needs to handle both shapes.
			let dragged: LocalFileSystemItem[] = [];
			try {
				const itemHandles = JSON.parse(item.value)?.itemHandles ?? [];
				const localFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
				if (!localFolder) {
					console.log('CP/M IDE: Local->CP/M drop ignored (no workspace folder)');
					return;
				}
				dragged = LocalFileSystemItem.fromDataTransferItemHandles(itemHandles, localFolder);
			} catch (error) {
				console.error('CP/M IDE: failed to parse Local->CP/M drop payload:', error, item.value);
			}
			if (dragged.length === 0) {
				console.log('CP/M IDE: Local->CP/M drop payload was empty/unparseable - nothing to transfer', item.value);
			}

			const filePaths = dragged
				.filter(item => !item.isDirectory && item.resourceUri)
				.map(item => {
					const uri = vscode.Uri.from(item.resourceUri!);
					return uri.fsPath;
				});

			if (filePaths.length === 0) {
				return;
			}

			await afterDropSettles();
			const confirmed = await vscode.window.showWarningMessage(
				'Transfer these files from Local to CP/M?',
				{ modal: true, detail: filePaths.map(p => path.basename(p)).join('\n') },
				'OK'
			);
			if (confirmed !== 'OK') {
				return;
			}

			const targetDrive = cpmDropTargetDrive(target) ?? await resolveTargetDrive(serialTerminal, deps.getCpmFileExplorer(), filePaths.length);
			if (!targetDrive) {
				return;
			}
			if (await serialTerminal.sendFilesToDevice(filePaths, targetDrive)) {
				await deps.getCpmFileExplorer()?.refreshDrive(targetDrive);
			}
		}
	};
}

/** Reverse direction of createCpmFilesDragAndDrop - see its comment. */
export function createLocalFilesDragAndDrop(deps: DragAndDropDeps): vscode.TreeDragAndDropController<LocalFileSystemItem> {
	return {
		dragMimeTypes: [LOCAL_TREE_MIME],
		dropMimeTypes: [CPM_TREE_MIME],

		handleDrag(source, dataTransfer) {
			// vscode auto drags between the two trees, so we can just pass the source items as-is.
		},

		async handleDrop(target, dataTransfer) {
			const serialTerminal = deps.getSerialTerminal();
			const item = dataTransfer.get(CPM_TREE_MIME);
			if (!item || !serialTerminal) {
				console.log(`CP/M IDE: CP/M->Local drop ignored (${!item ? 'no CPM_TREE_MIME payload' : 'no active connection'})`);
				return;
			}

			// Dragging between two different tree views round-trips the payload
			// through VS Code's own JSON serialization (unlike a drag within a
			// single tree, where DataTransferItem.value stays the live object) -
			// so this needs to handle both shapes.
			let dragged: CpmFileItem[] = [];
			try {
				const itemHandles = JSON.parse(item.value)?.itemHandles ?? [];
				dragged = CpmFileItem.fromDataTransferItemHandles(itemHandles);
			} catch (error) {
				console.error('CP/M IDE: failed to parse CP/M->Local drop payload:', error, item.value);
			}
			if (dragged.length === 0) {
				console.log('CP/M IDE: CP/M->Local drop payload was empty/unparseable - nothing to transfer', item.value);
				return;
			}

			await afterDropSettles();
			const confirmed = await vscode.window.showWarningMessage(
				'Transfer these files from CP/M to Local?',
				{ modal: true, detail: dragged.map(item => `${item.fileName} (${item.drive}:)`).join('\n') },
				'OK'
			);
			if (confirmed !== 'OK') {
				return;
			}

			const cpmFileExplorer = deps.getCpmFileExplorer();
			if (await serialTerminal.receiveFilesFromDevice(
				dragged.map(item => ({
					fileName: item.fileName,
					drive: item.drive,
					sizeBytes: cpmFileExplorer?.totalSizeBytes(item.drive, item.fileName) ?? item.sizeBytes,
				})),
				localDropTargetDir(target)
			)) {
				deps.getLocalFileExplorer()?.refresh();
			}
		}
	};
}
