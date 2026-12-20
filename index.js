import * as mcpClient from '@deepseek-ai/dsh-mcp-client';
import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem';
import { buildMcpConfig, buildSkillsConfig } from './lib/plugin-config.js';

export const name = 'bili-browsing';

export function apply(ctx, config = {}) {
  ctx.plugin(mcpClient, buildMcpConfig(config));
  ctx.plugin(skillFilesystem, buildSkillsConfig());
}
