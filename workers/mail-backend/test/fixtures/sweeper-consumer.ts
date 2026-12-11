import type { ConfirmAnswer } from '../../src/sweep-ledger.ts';
import type { Sweeper } from '../../src/sweeper-do.ts';
import type { Env, SweeperReferences } from '../../src/worker.ts';

export async function holdThenConfirm(env: Pick<Env, 'SWEEPER'>, workspaceId: string, digest: string, holder: string) {
  const sweeper = env.SWEEPER.getByName(workspaceId);
  const key: string = await sweeper.holdProvisional({ kind: 'raw', digest }, holder);
  const answers: ConfirmAnswer[] = await sweeper.confirm([{ key, holder }]);
  return { key, answers };
}

type Implements<T extends SweeperReferences> = T;
export type SweeperImplementsBinding = Implements<Pick<Sweeper, keyof SweeperReferences>>;
