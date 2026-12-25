import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { type } from 'arktype';
import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { type PasskeyState, passkeyStateSchema } from '../auth/passkey.store';
import { ResetState } from '../system-reset/reset-state';
import { UserRepository } from './user.repository';

type Operator = Awaited<ReturnType<UserRepository['getOperators']>>[number];

type Account = PasskeyState['users'][string];

const ES256 = -7;
const RS256 = -257;

/** Sentinel gets plain key parts, so it does not need to understand COSE. */
const passkey = ({ id, rpID, publicKey }: Account['credentials'][number]): object[] => {
  const { decodeCredentialPublicKey }: typeof import('@simplewebauthn/server/helpers') = require('@simplewebauthn/server/helpers');
  const parts = decodeCredentialPublicKey(new Uint8Array(Buffer.from(publicKey, 'base64url'))) as unknown as Map<number, number | Uint8Array>;
  const part = (label: number) => Buffer.from(parts.get(label) as Uint8Array).toString('base64url');
  const kind = parts.get(3);
  if (kind === ES256) return [{ id, host: rpID, kind: 'es256', x: part(-2), y: part(-3) }];
  if (kind === RS256) return [{ id, host: rpID, kind: 'rs256', n: part(-1), e: part(-2) }];
  return [];
};

export const recoveryAccounts = (operators: Operator[], accounts: Record<string, Account | undefined> = {}) =>
  JSON.stringify({
    version: 1,
    operators: [...operators]
      .sort((left, right) => left.id - right.id)
      .map(({ id, password, totpEnabled, totpSecret, salt }) => {
        const totp = totpEnabled && totpSecret && salt ? { secret: totpSecret, salt } : null;
        const account = accounts[id];
        const binding = totp && sha256Hex(`${totp.secret}/${totp.salt}`);
        return {
          id,
          password,
          totp,
          passkeys: account?.credentials.flatMap(passkey) ?? [],
          codeAfterPasskey: Boolean(binding && account?.totpAfterPasskey === binding),
        };
      }),
  });

/** Lets Sentinel check the operator while Core and its database are down. */
@Injectable()
export class RecoveryAccountsService implements OnApplicationBootstrap {
  constructor(
    private readonly users: UserRepository,
    @Inject(ConfigurationService) private readonly config: { get(key: 'directories'): { dataDir: string } },
    private readonly logger: LoggerService,
  ) {}

  async onApplicationBootstrap() {
    this.users.onCredentialsCommitted = () => this.save();
    await this.save();
  }

  /** Without them the password still opens Sentinel. */
  private async passkeys(folder: string) {
    try {
      const state = passkeyStateSchema(JSON.parse(await fs.readFile(path.join(folder, 'passkeys.json'), 'utf8')));
      if (state instanceof type.errors) return {};
      for (const { credentials } of Object.values(state.users)) credentials.forEach(passkey);
      return state.users;
    } catch {
      return {};
    }
  }

  async save() {
    const { dataDir } = this.config.get('directories');
    const file = path.join(dataDir, 'state', 'auth', 'recovery.json');
    try {
      const operators = await this.users.getOperators();
      const text = recoveryAccounts(operators, await this.passkeys(path.dirname(file)));
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      if ((await fs.readFile(file, 'utf8').catch(() => null)) !== text) await writePrivateFile(file, text);
      if (operators.length)
        await new ResetState(dataDir).forgetAccounts().catch((error) => this.logger.error('Could not remove old recovery accounts', error));
    } catch (error) {
      // An old password must never keep opening Sentinel.
      await fs.rm(file, { force: true }).catch(() => undefined);
      this.logger.error('Sentinel could not receive the current sign-in details', error);
    }
  }
}
