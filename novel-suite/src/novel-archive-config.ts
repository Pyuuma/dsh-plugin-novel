import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { NovelArchive } from './novel-archive.ts'

export interface Config {
  projectRoot?: string
  archiveRoot?: string
}

export const Config: z<Config> = z.object({
  projectRoot: z.string(),
  archiveRoot: z.string(),
})

export function resolveNovelProjectRoot(configured?: string): string {
  return resolve(configured?.trim() || process.env.DSH_NOVEL_PROJECT_ROOT?.trim() || process.cwd())
}

export function openNovelArchive(config: Config): NovelArchive {
  const dshHome = process.env.DSH_HOME?.trim()
  const home = dshHome?.startsWith('~/') ? join(homedir(), dshHome.slice(2)) : dshHome
  const archiveRoot = config.archiveRoot?.trim()
    || process.env.DSH_NOVEL_ARCHIVE_ROOT?.trim()
    || join(home || join(homedir(), '.dsh'), 'novel-archive')
  return new NovelArchive(resolveNovelProjectRoot(config.projectRoot), resolve(archiveRoot))
}
