const version: string = process.versions.bun ?? "";
process.stdout.write(`pi-cohort-bun:${version}`);
