import {
	ArrowLeft,
	Clapperboard,
	Film,
	Globe,
	Link2,
	Lock,
	Play,
} from "lucide-react";
import * as React from "react";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../../../components/ui/dialog";
import { Input } from "../../../components/ui/input";
import { Label } from "../../../components/ui/label";
import { Skeleton } from "../../../components/ui/skeleton";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../../components/ui/tabs";
import {
	useMediaCollection,
	useMediaLibrary,
} from "../../media/hooks/useMedia";
import type { WatchMediaInput } from "../types";

export interface MediaPickerDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSelect: (media: WatchMediaInput) => void;
}

function formatDuration(seconds: number | null): string | null {
	if (!seconds) return null;
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = Math.floor(seconds % 60);
	return h
		? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
		: `${m}:${String(s).padStart(2, "0")}`;
}

export function MediaPickerDialog({
	open,
	onOpenChange,
	onSelect,
}: MediaPickerDialogProps) {
	const [selectedSlug, setSelectedSlug] = React.useState<string | null>(null);
	const [url, setUrl] = React.useState("");
	const [title, setTitle] = React.useState("");
	const urlInputId = React.useId();
	const titleInputId = React.useId();

	const libraryQuery = useMediaLibrary();
	const collectionQuery = useMediaCollection(selectedSlug ?? undefined);

	const collections = libraryQuery.data?.collections ?? [];
	const entries = (collectionQuery.data?.entries ?? []).filter(
		(e) => !e.client_encrypted,
	);

	const handleSelectLibraryFile = (fileId: number) => {
		onSelect({ kind: "library", fileId });
		onOpenChange(false);
	};

	const handleUrlSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		const trimmed = url.trim();
		if (!trimmed) return;
		onSelect({
			kind: "url",
			url: trimmed,
			title: title.trim() || undefined,
		});
		setUrl("");
		setTitle("");
		onOpenChange(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-xl">
				<DialogHeader>
					<DialogTitle>Choose a video</DialogTitle>
					<DialogDescription>
						Pick a title from your media library or load a direct video URL for
						everyone in the room.
					</DialogDescription>
				</DialogHeader>

				<Tabs defaultValue="library" className="w-full">
					<TabsList className="grid w-full grid-cols-2">
						<TabsTrigger value="library">
							<Clapperboard className="size-4" aria-hidden="true" />
							Media Library
						</TabsTrigger>
						<TabsTrigger value="url">
							<Link2 className="size-4" aria-hidden="true" />
							Direct URL
						</TabsTrigger>
					</TabsList>

					<TabsContent value="library" className="space-y-3">
						{selectedSlug ? (
							<div className="space-y-3">
								<div className="flex items-center justify-between gap-2">
									<Button
										type="button"
										variant="ghost"
										size="sm"
										onClick={() => setSelectedSlug(null)}
									>
										<ArrowLeft className="size-4" aria-hidden="true" />
										All collections
									</Button>
									{collectionQuery.data && (
										<span className="truncate text-sm font-medium">
											{collectionQuery.data.title}
										</span>
									)}
								</div>

								{collectionQuery.isLoading ? (
									<div className="space-y-2">
										<Skeleton className="h-11 w-full rounded-md" />
										<Skeleton className="h-11 w-full rounded-md" />
									</div>
								) : entries.length === 0 ? (
									<p className="py-8 text-center text-sm text-muted-foreground">
										No streamable entries in this collection.
									</p>
								) : (
									<ul className="max-h-72 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70">
										{entries.map((entry) => {
											const dur = formatDuration(entry.duration_seconds);
											return (
												<li key={entry.file_id}>
													<button
														type="button"
														onClick={() =>
															handleSelectLibraryFile(entry.file_id)
														}
														className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-secondary/60 focus-visible:bg-secondary/60 focus-visible:outline-none"
													>
														<div className="flex min-w-0 items-center gap-2.5">
															<Play
																className="size-4 shrink-0 text-primary"
																aria-hidden="true"
															/>
															<span className="truncate text-sm font-medium">
																{entry.title}
															</span>
														</div>
														{dur && (
															<span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
																{dur}
															</span>
														)}
													</button>
												</li>
											);
										})}
									</ul>
								)}
							</div>
						) : libraryQuery.isLoading ? (
							<div className="space-y-2">
								<Skeleton className="h-12 w-full rounded-md" />
								<Skeleton className="h-12 w-full rounded-md" />
							</div>
						) : collections.length === 0 ? (
							<p className="py-8 text-center text-sm text-muted-foreground">
								No published media collections found. Publish a folder to the
								Media Library or paste a direct video URL instead.
							</p>
						) : (
							<ul className="max-h-72 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70">
								{collections.map((c) => (
									<li key={c.slug}>
										<button
											type="button"
											onClick={() => setSelectedSlug(c.slug)}
											className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-secondary/60 focus-visible:bg-secondary/60 focus-visible:outline-none"
										>
											<div className="flex min-w-0 items-center gap-2.5">
												<Film
													className="size-4 shrink-0 text-primary"
													aria-hidden="true"
												/>
												<div className="min-w-0">
													<p className="truncate text-sm font-medium">
														{c.title}
													</p>
													<p className="text-xs text-muted-foreground">
														{c.entry_count}{" "}
														{c.entry_count === 1 ? "title" : "titles"}
													</p>
												</div>
											</div>
											<Badge
												variant="outline"
												className="shrink-0 gap-1 text-xs"
											>
												{c.visibility === "public" ? (
													<Globe className="size-3" aria-hidden="true" />
												) : (
													<Lock className="size-3" aria-hidden="true" />
												)}
												{c.visibility}
											</Badge>
										</button>
									</li>
								))}
							</ul>
						)}
					</TabsContent>

					<TabsContent value="url">
						<form onSubmit={handleUrlSubmit} className="space-y-4">
							<div className="space-y-1.5">
								<Label htmlFor={urlInputId}>Video URL</Label>
								<Input
									id={urlInputId}
									type="url"
									required
									value={url}
									onChange={(e) => setUrl(e.target.value)}
									placeholder="https://example.com/video.mp4"
								/>
							</div>
							<div className="space-y-1.5">
								<Label htmlFor={titleInputId}>Display title (optional)</Label>
								<Input
									id={titleInputId}
									value={title}
									onChange={(e) => setTitle(e.target.value)}
									placeholder="Movie night"
									maxLength={200}
								/>
							</div>
							<DialogFooter>
								<Button
									type="button"
									variant="ghost"
									onClick={() => onOpenChange(false)}
								>
									Cancel
								</Button>
								<Button type="submit" disabled={!url.trim()}>
									Load Video
								</Button>
							</DialogFooter>
						</form>
					</TabsContent>
				</Tabs>
			</DialogContent>
		</Dialog>
	);
}
