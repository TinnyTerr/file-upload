import { KeyRound } from "lucide-react";
import { useState } from "react";
import { Button } from "public/src/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "public/src/components/ui/dialog";
import { Input } from "public/src/components/ui/input";
import { Label } from "public/src/components/ui/label";
import { errorMessage } from "public/src/config/api";
import { verifyFolderKey } from "public/src/features/directories/lib/folderKey";
import type { Directory } from "public/src/features/directories/types";
import { bytesToBase64Url } from "public/src/lib/base64url";
import { useRevealedKeys } from "../hooks/useRevealedKeys";

/** Pull the key out of a pasted share URL, or accept a bare key. */
function extractClientKey(value: string): string {
	const trimmed = value.trim();
	const idx = trimmed.indexOf("#ek=");
	if (idx === -1) return trimmed;
	return trimmed.slice(idx + 4).split(/[?&#]/)[0];
}

/**
 * An end-to-end folder's key never reached this server, so the browser has to
 * be handed it before anything can be encrypted *into* that folder. The key is
 * checked against the folder's `key_check_blob` before we accept it -- getting
 * this wrong silently would produce a folder full of files nobody can read.
 */
export function UnlockFolderDialog({
	dir,
	open,
	onOpenChange,
	onUnlocked,
}: {
	dir: Directory;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onUnlocked: (key: Uint8Array) => void;
}) {
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const { remember } = useRevealedKeys();

	const submit = async () => {
		setError(null);
		if (!dir.key_check_blob) {
			setError("This folder has no key check stored; it can't be verified.");
			return;
		}
		setBusy(true);
		try {
			const key = await verifyFolderKey(
				extractClientKey(value),
				dir.key_check_blob,
			);
			const b64 = bytesToBase64Url(key);
			remember("folder", dir.inherited_from_directory_id ?? dir.id, b64);
			remember("folder", dir.id, b64);
			setValue("");
			onUnlocked(key);
			onOpenChange(false);
		} catch (err) {
			// AES-GCM auth-tag failure (the common case: a wrong key) throws with
			// no useful message in most browsers, so this fallback is the message
			// that actually shows up for the dialog's whole reason for existing.
			setError(errorMessage(err) || "That key doesn't open this folder.");
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-sm" data-sentry-mask>
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2">
						<KeyRound className="size-4" /> Unlock “{dir.title}”
					</DialogTitle>
					<DialogDescription>
						This folder is end-to-end encrypted. Paste its key (or the full
						share link) so your browser can encrypt into it.
					</DialogDescription>
				</DialogHeader>
				<div className="space-y-1.5">
					<Label htmlFor="folder-key">Folder key</Label>
					<Input
						id="folder-key"
						autoFocus
						placeholder="#ek=… or the key itself"
						value={value}
						onChange={(e) => setValue(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") submit();
						}}
					/>
				</div>
				{error && (
					<p className="text-sm font-medium text-destructive">{error}</p>
				)}
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
					<Button onClick={submit} loading={busy} disabled={!value.trim()}>
						Unlock
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
