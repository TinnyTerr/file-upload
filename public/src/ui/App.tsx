import { type FormEvent, useCallback, useEffect, useState } from "react";
import {
	account,
	auth,
	directories,
	drive,
	errorMessage,
	files,
} from "../logic";

export function App() {
	const [user, setUser] = useState<account.CurrentUser | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");

	const [loc, setLoc] = useState<drive.DriveLocation>("root");
	const [children, setChildren] = useState<drive.DriveChildren | null>(null);
	const [newFolder, setNewFolder] = useState("");

	const loadDrive = useCallback(async (target: drive.DriveLocation) => {
		const data = await drive.getDriveChildren(target);
		setChildren(data);
	}, []);

	useEffect(() => {
		account
			.getMe()
			.then((me) => {
				setUser(me);
				return loadDrive("root");
			})
			.catch(() => setUser(null))
			.finally(() => setLoading(false));
	}, [loadDrive]);

	async function onLogin(e: FormEvent) {
		e.preventDefault();
		setError(null);
		try {
			await auth.login(username, password);
			const me = await account.getMe();
			setUser(me);
			setPassword("");
			await loadDrive("root");
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function onLogout() {
		await auth.logout();
		setUser(null);
		setChildren(null);
		setLoc("root");
	}

	async function openFolder(target: drive.DriveLocation) {
		setError(null);
		try {
			setLoc(target);
			await loadDrive(target);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function onCreateFolder(e: FormEvent) {
		e.preventDefault();
		if (!newFolder.trim()) return;
		setError(null);
		try {
			await directories.createDirectory({
				title: newFolder.trim(),
				parent_directory_id: loc === "root" ? null : loc,
			});
			setNewFolder("");
			await loadDrive(loc);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function onUpload(fileList: FileList | null) {
		if (!fileList?.length) return;
		setError(null);
		try {
			for (const file of Array.from(fileList)) {
				await files.performUpload({
					file,
					options: {
						directory_id: loc === "root" ? null : loc,
						encryption_mode: "none",
					},
				});
			}
			await loadDrive(loc);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	if (loading) return <p>Loading…</p>;

	if (!user) {
		return (
			<main>
				<h1>Oxymoron</h1>
				{error && <p role="alert">{error}</p>}
				<form
					onSubmit={onLogin}
					style={{ display: "grid", gap: 8, maxWidth: 280 }}
				>
					<input
						value={username}
						onChange={(e) => setUsername(e.target.value)}
						placeholder="Username or email"
						required
					/>
					<input
						type="password"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						placeholder="Password"
						required
					/>
					<button type="submit">Sign in</button>
				</form>
			</main>
		);
	}

	return (
		<main>
			<header
				style={{
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center",
					marginBottom: 16,
				}}
			>
				<strong>Oxymoron — {user.username}</strong>
				<button type="button" onClick={onLogout}>
					Sign out
				</button>
			</header>

			{error && <p role="alert">{error}</p>}

			<nav style={{ display: "flex", gap: 6, marginBottom: 12 }}>
				<button type="button" onClick={() => void openFolder("root")}>
					My Drive
				</button>
				{children?.breadcrumbs.map((crumb) => (
					<button
						key={crumb.id}
						type="button"
						onClick={() => void openFolder(crumb.id)}
					>
						/ {crumb.title}
					</button>
				))}
			</nav>

			<div
				style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}
			>
				<form onSubmit={onCreateFolder} style={{ display: "flex", gap: 4 }}>
					<input
						value={newFolder}
						onChange={(e) => setNewFolder(e.target.value)}
						placeholder="New folder"
					/>
					<button type="submit">Create</button>
				</form>
				<input
					type="file"
					multiple
					onChange={(e) => void onUpload(e.target.files)}
				/>
			</div>

			<ul style={{ listStyle: "none", padding: 0, display: "grid", gap: 6 }}>
				{children?.directories.map((dir) => (
					<li
						key={`d-${dir.id}`}
						style={{ display: "flex", justifyContent: "space-between", gap: 8 }}
					>
						<button type="button" onClick={() => void openFolder(dir.id)}>
							[DIR] {dir.title}
						</button>
						<button
							type="button"
							onClick={async () => {
								await directories.deleteDirectory(dir.id);
								await loadDrive(loc);
							}}
						>
							Delete
						</button>
					</li>
				))}
				{children?.files.map((file) => (
					<li
						key={`f-${file.id}`}
						style={{ display: "flex", justifyContent: "space-between", gap: 8 }}
					>
						<span>{file.original_filename}</span>
						<button
							type="button"
							onClick={async () => {
								await files.deleteFile(file.id);
								await loadDrive(loc);
							}}
						>
							Delete
						</button>
					</li>
				))}
			</ul>
		</main>
	);
}
