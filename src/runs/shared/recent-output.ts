export function appendRecentOutput(progress: { recentOutput?: string[]; recentHistoryCut?: boolean }, text: string): void {
	const lines = text.split(/\r\n|\r|\n/);
	if (lines.length > 10) progress.recentHistoryCut = true;
	const recent = progress.recentOutput ??= [];
	recent.push(...lines.slice(-10).filter(line => line.trim()));
	if (recent.length > 50) {
		recent.splice(0, recent.length - 50);
		progress.recentHistoryCut = true;
	}
}
