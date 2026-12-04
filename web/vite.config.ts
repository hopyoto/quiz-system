import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function ensureTrailingSlash(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

/**
 * Resolve Vite base path for production builds:
 * 1. Explicit GITHUB_PAGES_BASE if provided
 * 2. Auto-derived from GITHUB_REPOSITORY in GitHub Actions (e.g., /quiz-system/)
 * 3. Relative './' for local build & vite preview
 */
function resolveBuildBase(): string {
  const explicit = process.env.GITHUB_PAGES_BASE;
  if (explicit && explicit.trim() !== '') {
    return ensureTrailingSlash(explicit);
  }

  if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY) {
    const repoName = process.env.GITHUB_REPOSITORY.split('/')[1]?.trim();
    if (repoName) {
      if (repoName.endsWith('.github.io')) {
        return '/';
      }
      return `/${repoName}/`;
    }
  }

  return './';
}

export default defineConfig(({ command }) => ({
  plugins: [react()],
  base: command === 'build' ? resolveBuildBase() : '/',
}));
