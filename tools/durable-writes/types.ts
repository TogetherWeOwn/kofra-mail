import type { StoreKind, Subsystem } from './analyzer.ts';

export type RecoveryRecord = {
  readonly kind: 'durable_record';
  readonly table: string;
  readonly column: string;
  readonly schemaFile: string;
  readonly note: string;
};

export type SingleStepRecovery = {
  readonly kind: 'single_atomic';
  readonly note: string;
};

export type TrackedGapRecovery = {
  readonly kind: 'tracked_gap';
  readonly issue: `#${number}`;
  readonly note: string;
};

export type DurableWriteEntry =
  | {
      readonly subsystem: Subsystem;
      readonly stores: readonly StoreKind[];
      readonly multiStep: true;
      readonly recovery: RecoveryRecord | TrackedGapRecovery;
      readonly crashTests: readonly [string, ...string[]];
    }
  | {
      readonly subsystem: Subsystem;
      readonly stores: readonly StoreKind[];
      readonly multiStep: false;
      readonly recovery: SingleStepRecovery | RecoveryRecord;
      readonly crashTests: readonly [string, ...string[]];
    };
