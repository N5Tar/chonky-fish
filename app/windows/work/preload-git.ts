import { setGitProgramResolver } from '../../desktop/work/git-worktrees.ts'
import { windowsGitTool } from './git.ts'

setGitProgramResolver(windowsGitTool)
