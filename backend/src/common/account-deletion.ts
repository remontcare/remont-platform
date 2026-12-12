import { BadRequestException } from '@nestjs/common';

/**
 * Customer account deletion (Google Play's in-app deletion requirement).
 *
 * Flow: the customer asks from the app (POST /users/me/delete-request) → a DeleteRequest of type
 * CUSTOMER is queued for a SUPER_ADMIN in Admin → Delete Requests and every session is signed out
 * at once → on approval, anonymizeCustomer() erases the personal data.
 *
 * What is erased: name, phone, email, photo, referral code, OTP state, saved addresses (the rows
 * stay because past orders point at them, their contents are wiped), the saved cart, push tokens.
 * What is kept: orders, invoices, payments and wallet history — GST law requires tax records to be
 * retained; they keep the address snapshot frozen on each order for the same reason. The account
 * can never sign in again (blocked; its phone number is released so the person may re-register).
 */

/** Orders in these states are finished; anything else is an open booking that blocks deletion. */
export const FINISHED_ORDER_STATUSES = ['COMPLETED', 'INVOICED', 'CLOSED', 'CANCELLED', 'REFUNDED'];

/** Why this customer can't be deleted yet, or null when nothing is in the way. */
export async function deletionBlocker(prisma: any, userId: string): Promise<string | null> {
  const [open, user] = await Promise.all([
    prisma.order.count({ where: { customerId: userId, status: { notIn: FINISHED_ORDER_STATUSES } } }),
    prisma.user.findUnique({ where: { id: userId }, select: { walletBalance: true } }),
  ]);
  if (open > 0) return `You have ${open} open booking${open > 1 ? 's' : ''}. Please complete or cancel ${open > 1 ? 'them' : 'it'} before deleting your account.`;
  if (user && Number(user.walletBalance) > 0) return 'Your Remont wallet still has a balance. Please contact support to get it refunded before deleting your account.';
  return null;
}

export async function anonymizeCustomer(prisma: any, userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
  if (!user) throw new BadRequestException('Customer not found');
  if (user.role !== 'CUSTOMER') throw new BadRequestException('Only customer accounts are deleted this way');
  const blocker = await deletionBlocker(prisma, userId);
  if (blocker) throw new BadRequestException(`Cannot delete yet: ${blocker}`);
  const now = new Date();
  await prisma.$transaction(async (tx: any) => {
    await tx.user.update({
      where: { id: userId },
      data: {
        name: 'Deleted user', phone: `deleted-${userId}`, email: null, avatarUrl: null, referralCode: null,
        otpCode: null, otpExpiresAt: null, isBlocked: true,
      },
    });
    await tx.address.updateMany({
      where: { userId },
      data: { label: 'Deleted', fullAddress: 'Deleted', area: '', landmark: '', latitude: 0, longitude: 0, accuracy: null, placeId: null, formattedAddress: null, isDefault: false },
    });
    await tx.cart.deleteMany({ where: { userId } });
    await tx.deviceToken.deleteMany({ where: { userId } });
    await tx.refreshSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  });
  return { deleted: true };
}
