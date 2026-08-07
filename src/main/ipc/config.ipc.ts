import { createHandler } from '../utils/ipc-wrapper';
import { z } from 'zod';
import { createValidatedHandler } from '../utils/ipc-wrapper';
import { loadConfig, saveConfig, type Config } from '../modules/config';
import { applyCapacityConfig } from '../modules/userscripts';

const capacityField = (min: number, max: number) => z.number().int().min(min).max(max);

export function registerConfigIPC(): void {
  createHandler('load-config', () => loadConfig());
  createValidatedHandler('save-config', z.object({
    flashVersion: z.string().regex(/^\d+\.\d+\.\d+\.\d+$/).optional(),
    lowEndMode: z.boolean().optional(),
    downloadEngine: z.enum(['chromium', 'aria2']).optional(),
    downloadDir: z.string().max(32767).optional(),
    userscriptMaxResponseMB: capacityField(1, 64).optional(),
    userscriptTimeoutSeconds: capacityField(1, 120).optional(),
    userscriptMaxConcurrentPerScript: capacityField(1, 16).optional(),
    userscriptMaxConcurrentGlobal: capacityField(1, 64).optional(),
    userscriptDownloadMaxMB: capacityField(1, 64).optional(),
    userscriptDownloadConcurrent: capacityField(1, 16).optional(),
    userscriptMaxValueKB: capacityField(1, 1024).optional(),
  }).strict(), (cfg: Partial<Config>) => {
    const ok = saveConfig(cfg);
    // 容量配置保存后热应用(无需重启)
    applyCapacityConfig(cfg);
    return ok;
  });
}
