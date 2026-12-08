import { useQuery } from "@tanstack/react-query";
import {
	ArrowLeft,
	Clapperboard,
	Film,
	FolderOpen,
	Globe,
	Link2,
	Lock,
	Play,
	Search,
	Sparkles,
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
import { Switch } from "../../../components/ui/switch";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../../components/ui/tabs";
import { formatBytes } from "../../../lib/bytes";
import { filesService } from "../../files/services/filesService";
import { isKeyHeldByUser } from "../../files/types";
import {
	useMediaCollection,
	useMediaLibrary,
} from "../../media/hooks/useMedia";
import { watchService } from "../services/watchService";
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

function isPlayableContentType(ct: string | null): boolean {
	if (!ct) return false;
	return ct.startsWith("video/") || ct.startsWith("audio/");
}

export function MediaPickerDialog({
	open,
	onOpenChange,
	onSelect,
}: MediaPickerDialogProps) {
	const [selectedSlug, setSelectedSlug] = React.useState<string | null>(null);
	const [fileSearch, setFileSearch] = React.useState("");
	const [url, setUrl] = React.useState("");
	const [title, setTitle] = React.useState("");
	const [optimizeForNetwork, setOptimizeForNetwork] = React.useState(false);
	const urlInputId = React.useId();
	const titleInputId = React.useId();
	const optimizeSwitchId = React.useId();

	const libraryQuery = useMediaLibrary();
	const collectionQuery = useMediaCollection(selectedSlug ?? undefined);
	const filesQuery = useQuery({
		queryKey: ["files"],
		queryFn: filesService.list,
		enabled: open,
		staleTime: 15_000,
	});
	const capabilitiesQuery = useQuery({
		queryKey: ["w2g", "capabilities"],
		queryFn: watchService.capabilities,
		enabled: open,
		staleTime: 60_000,
	});

	const ffmpegReady = capabilitiesQuery.data?.ffmpeg_ready ?? false;
	const ffmpegDisabledReason = capabilitiesQuery.data
		? !capabilitiesQuery.data.ffmpeg_optimize_enabled
			? "Disabled by server configuration (W2G_FFMPEG_OPTIMIZE)"
			: !capabilitiesQuery.data.ffmpeg_available
				? "ffmpeg is not installed on this server"
				: null
		: null;

	const collections = libraryQuery.data?.collections ?? [];
	const entries = (collectionQuery.data?.entries ?? []).filter(
		(e) => !e.client_encrypted,
	);

	const playableFiles = React.useMemo(() => {
		const list = (filesQuery.data ?? []).filter(
			(f) =>
				isPlayableContentType(f.content_type) &&
				!isKeyHeldByUser(f.encryption_mode) &&
				!f.password_locked,
		);
		const q = fileSearch.trim().toLowerCase();
		if (!q) return list;
		return list.filter((f) => f.original_filename.toLowerCase().includes(q));
	}, [filesQuery.data, fileSearch]);

	const handleSelectLibraryFile = (fileId: number) => {
		onSelect({
			kind: "library",
			fileId,
			optimizeForNetwork: ffmpegReady && optimizeForNetwork,
		});
		onOpenChange(false);
	};

	const handleSelectOwnFile = (fileId: number) => {
		onSelect({
			kind: "file",
			fileId,
			optimizeForNetwork: ffmpegReady && optimizeForNetwork,
		});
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
						Pick a title from the media library, select one of your uploaded
						files, or load a direct video URL for everyone in the room.
					</DialogDescription>
				</DialogHeader>

				{/* FFmpeg network-optimization gate */}
				<div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-secondary/25 px-3 py-2.5">
					<div className="min-w-0 space-y-0.5">
						<Label
							htmlFor={optimizeSwitchId}
							className="flex items-center gap-1.5 text-xs font-medium"
						>
							<Sparkles className="size-3.5 text-primary" aria-hidden="true" />
							Optimize for network (FFmpeg)
						</Label>
						<p className="text-[11px] text-muted-foreground">
							{ffmpegDisabledReason ??
								"Pass through FFmpeg (+faststart MP4 remux/transcode) for faster seeking and smoother streaming."}
						</p>
					</div>
					<Switch
						id={optimizeSwitchId}
						checked={ffmpegReady && optimizeForNetwork}
						disabled={!ffmpegReady}
						onCheckedChange={setOptimizeForNetwork}
					/>
				</div>

				<Tabs defaultValue="library" className="w-full">
					<TabsList className="grid w-full grid-cols-3">
						<TabsTrigger value="library">
							<Clapperboard className="size-4" aria-hidden="true" />
							Media Library
						</TabsTrigger>
						<TabsTrigger value="files">
							<FolderOpen className="size-4" aria-hidden="true" />
							My Files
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
								No published media collections found. Pick from My Files or
								paste a direct video URL instead.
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

					<TabsContent value="files" className="space-y-3">
						<div className="relative">
							<Search
								className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
								aria-hidden="true"
							/>
							<Input
								value={fileSearch}
								onChange={(e) => setFileSearch(e.target.value)}
								placeholder="Filter your video & audio files…"
								className="h-8 pl-8 text-xs"
							/>
						</div>

						{filesQuery.isLoading ? (
							<div className="space-y-2">
								<Skeleton className="h-11 w-full rounded-md" />
								<Skeleton className="h-11 w-full rounded-md" />
							</div>
						) : filesQuery.isError ? (
							<p className="py-8 text-center text-sm text-muted-foreground">
								Sign in to pick from your uploaded files.
							</p>
						) : playableFiles.length === 0 ? (
							<p className="py-8 text-center text-sm text-muted-foreground">
								{fileSearch.trim()
									? "No matching video or audio files."
									: "No streamable video or audio files in your drive."}
							</p>
						) : (
							<ul className="max-h-72 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70">
								{playableFiles.map((file) => {
									const hasPublicLink = file.links.some(
										(l) => l.active && l.max_uses === null && !l.expires_at,
									);
									return (
										<li key={file.id}>
											<button
												type="button"
												onClick={() => handleSelectOwnFile(file.id)}
												className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-secondary/60 focus-visible:bg-secondary/60 focus-visible:outline-none"
											>
												<div className="flex min-w-0 items-center gap-2.5">
													<Play
														className="size-4 shrink-0 text-primary"
														aria-hidden="true"
													/>
													<div className="min-w-0">
														<p className="truncate text-sm font-medium">
															{file.original_filename}
														</p>
														<p className="text-[11px] text-muted-foreground">
															{formatBytes(file.size_bytes)} ·{" "}
															{hasPublicLink
																? "Uses existing public link"
																: "Creates public stream link"}
														</p>
													</div>
												</div>
												<Badge
													variant="outline"
													className="shrink-0 gap-1 text-[11px]"
												>
													<Globe className="size-3" aria-hidden="true" />
													Public URL
												</Badge>
											</button>
										</li>
									);
								})}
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
