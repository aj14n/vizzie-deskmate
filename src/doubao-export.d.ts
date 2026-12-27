type ExportFile = { nodeId: string; format: string; bytes: Uint8Array };
export type SaveExport = (file: ExportFile, operationIndex: number) => Promise<Record<string, unknown>>;
export function exportSettings(node: SceneNode, op: Record<string, unknown>): ExportSettings;
