import { VitestTestRunner } from 'vitest/runners';
import { acquireTestBudget } from './lib/worktree-concurrency.mjs';

// The runner hooks bracket a single file even when Vitest reuses the Node
// environment. A custom environment loader can retain the first file's RPC.
export default class BudgetedRunner extends VitestTestRunner {
  release;

  async onBeforeCollect() {
    this.release = await acquireTestBudget(this.config.root);
  }

  onAfterRunFiles() {
    try {
      super.onAfterRunFiles();
    } finally {
      this.release?.();
    }
  }
}
