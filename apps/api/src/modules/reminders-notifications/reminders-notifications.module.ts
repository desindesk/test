import { Module } from '@nestjs/common';

/**
 * Replaceable transactional email port (Open Gate EMAIL-VENDOR-01).
 * Used ONLY for invitations, identity verification, mandatory notices, and permitted alerts —
 * never for Gmail/Outlook mailbox capture.
 */
export interface TransactionalEmailAdapterPort {
  readonly vendorStatus: 'unselected_open_gate';
  sendTransactionalEmail(params: {
    readonly toEmail: string;
    readonly subject: string;
    readonly textBody: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly accepted: boolean; readonly providerMessageId: string | null }>;
}

export const TRANSACTIONAL_EMAIL_PORT = Symbol('CWOS_TRANSACTIONAL_EMAIL_PORT');

@Module({})
export class RemindersNotificationsModule {}
