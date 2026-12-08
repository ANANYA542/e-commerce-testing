import { randomBytes } from 'node:crypto';
import { env } from '../../config/env.js';

export type MockOutcome = 'SUCCEED' | 'DECLINE';

export interface ChargeRequest {
  orderId: number;
  amountCents: number;
  method: 'MOCK_CARD';
  idempotencyKey: string;
  mockOutcome?: MockOutcome;
}
export interface ChargeResult {
  status: 'SUCCEEDED' | 'FAILED';
  providerRef: string | null;
  failureCode: 'CARD_DECLINED' | null;
}
export interface RefundResult {
  status: 'SUCCEEDED';
  providerRef: string;
}

/** Payment provider interface (D-24). Only a deterministic mock exists today. */
export interface PaymentProvider {
  readonly name: 'MOCK';
  readonly isMock: boolean;
  charge(req: ChargeRequest): Promise<ChargeResult>;
  refund(paymentRef: string | null, amountCents: number): Promise<RefundResult>;
}

const ref = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`;

export const mockProvider: PaymentProvider = {
  name: 'MOCK',
  isMock: true,
  async charge({ mockOutcome = 'SUCCEED' }) {
    return mockOutcome === 'SUCCEED'
      ? { status: 'SUCCEEDED', providerRef: ref('mock_ch'), failureCode: null }
      : { status: 'FAILED', providerRef: ref('mock_ch'), failureCode: 'CARD_DECLINED' };
  },
  async refund() {
    return { status: 'SUCCEEDED', providerRef: ref('mock_re') };
  },
};

export function paymentProvider(): PaymentProvider {
  switch (env.PAYMENT_PROVIDER) {
    case 'mock':
      return mockProvider;
  }
}
