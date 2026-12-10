export type ExportFile = { nodeId: string; format: string; name: string; mimeType: string; bytes: Uint8Array };
export type SaveExport = (file: ExportFile, operationIndex: number) => Promise<Record<string, unknown>>;
export function exportSettings(node: SceneNode, op: Record<string, unknown>): ExportSettings;
export function exportFile(node: SceneNode, settings: ExportSettings, bytes: Uint8Array): ExportFile;
