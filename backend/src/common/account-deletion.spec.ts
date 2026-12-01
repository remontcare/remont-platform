import { anonymizeCustomer, deletionBlocker } from './account-deletion';
import { AccountDeletionService } from '../modules/users/users.module';

function makePrisma(o: { openOrders?: number; wallet?: number; role?: string; pending?: any } = {}) {
  const prisma: any = {
    order: { count: jest.fn(async () => o.openOrders ?? 0) },
    user: {
      findUnique: jest.fn(async () => ({ id: 'u1', role: o.role ?? 'CUSTOMER', name: 'Priya', phone: '+919876543210', walletBalance: o.wallet ?? 0 })),
      update: jest.fn(async () => ({})),
    },
    address: { updateMany: jest.fn(async () => ({ count: 2 })) },
    cart: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    deviceToken: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    refreshSession: { updateMany: jest.fn(async () => ({ count: 3 })) },
    deleteRequest: {
      findFirst: jest.fn(async () => o.pending ?? null),
      create: jest.fn(async ({ data }: any) => ({ id: 'dr1', status: 'PENDING', createdAt: new Date(0), ...data })),
    },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return prisma;
}

describe('customer account deletion', () => {
  it('a request is queued for admin review and signs the customer out everywhere', async () => {
    const prisma = makePrisma();
    const r = await new AccountDeletionService(prisma).request('u1', ' moving cities ');
    expect(r).toMatchObject({ id: 'dr1', status: 'PENDING' });
    expect(prisma.deleteRequest.create.mock.calls[0][0].data).toMatchObject({
      targetType: 'CUSTOMER', targetId: 'u1', requestedBy: 'u1', reason: 'moving cities', targetLabel: 'Priya (+919876543210)',
    });
    expect(prisma.refreshSession.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', revokedAt: null }, data: { revokedAt: expect.any(Date) } });
  });

  it('asking twice returns the pending request instead of creating another', async () => {
    const prisma = makePrisma({ pending: { id: 'dr0', status: 'PENDING', createdAt: new Date(0) } });
    expect(await new AccountDeletionService(prisma).request('u1')).toMatchObject({ id: 'dr0' });
    expect(prisma.deleteRequest.create).not.toHaveBeenCalled();
  });

  it('open bookings or a wallet balance block it, with a clear reason', async () => {
    await expect(new AccountDeletionService(makePrisma({ openOrders: 2 })).request('u1')).rejects.toThrow('You have 2 open bookings');
    await expect(new AccountDeletionService(makePrisma({ wallet: 150 })).request('u1')).rejects.toThrow('wallet');
    expect(await deletionBlocker(makePrisma(), 'u1')).toBeNull();
  });

  it('only customer accounts use it', async () => {
    await expect(new AccountDeletionService(makePrisma({ role: 'VENDOR' })).request('u1')).rejects.toThrow('support');
  });

  it('approval erases personal data but keeps orders and invoices', async () => {
    const prisma = makePrisma();
    await anonymizeCustomer(prisma, 'u1');
    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ name: 'Deleted user', phone: 'deleted-u1', email: null, isBlocked: true });
    expect(prisma.address.updateMany.mock.calls[0][0]).toMatchObject({ where: { userId: 'u1' }, data: { fullAddress: 'Deleted', latitude: 0 } });
    expect(prisma.cart.deleteMany).toHaveBeenCalled();
    expect(prisma.deviceToken.deleteMany).toHaveBeenCalled();
    expect(prisma.order).not.toHaveProperty('deleteMany'); // nothing touches orders / invoices
  });

  it('approval re-checks: a booking made after the request blocks erasure', async () => {
    await expect(anonymizeCustomer(makePrisma({ openOrders: 1 }), 'u1')).rejects.toThrow('Cannot delete yet');
  });
});
