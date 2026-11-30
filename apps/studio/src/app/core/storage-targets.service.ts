import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type { File as HsmFile, StorageTarget, StorageTargetInput } from './generated/hsm.types.ts';
import { HsmOperations as ops } from './generated/hsm.operations.ts';

/**
 * HSM's storage targets through the gateway (ADR-0009; `storage:admin`): where files of each tier
 * are written — a channel's own, or the platform's. Disabled, never deleted; every change is
 * compare-and-set on the version read and audited. A credential is never here: an S3 target names
 * an entry in HSM's credentials Secret (`credentialRef`).
 */
@Injectable({ providedIn: 'root' })
export class StorageTargetsService {
  private readonly api = inject(ApiClient);

  list() {
    // HSM answers the list bare.
    return this.api.call(ops.listStorageTargets).as<StorageTarget[]>();
  }

  /** `platform` needs an unscoped storage:admin; `channel` is the caller's channel. */
  create(input: StorageTargetInput, scope: 'channel' | 'platform') {
    return this.api
      .call(ops.createStorageTarget, { query: { scope }, body: input })
      .as<StorageTarget>();
  }

  update(id: string, version: number, input: StorageTargetInput) {
    return this.api
      .call(ops.updateStorageTarget, { params: { id }, query: { version }, body: input })
      .as<StorageTarget>();
  }
}

/**
 * Where an asset's files are, as HSM — the system of record — has it (ADR-0009): each file's
 * target, path, tier and status, and its replicas. MAM's Files rows mirror the first part; the
 * replicas and the target are only here. `asset:read` on the files group.
 */
@Injectable({ providedIn: 'root' })
export class AssetLocationService {
  private readonly api = inject(ApiClient);

  of(assetId: string) {
    return this.api.call(ops.getAssetLocation, { params: { id: assetId } }).as<HsmFile[]>();
  }
}
