import { Module } from '@nestjs/common';
import { RecoveryAccountsService } from './recovery-accounts.service';
import { UserRepository } from './user.repository';

@Module({
  imports: [],
  controllers: [],
  providers: [UserRepository, RecoveryAccountsService],
  exports: [UserRepository],
})
export class UserModule {}
