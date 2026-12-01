import {
  Module, Injectable, Controller, Get, Patch, Post, Delete, Body, Param, UseGuards,
  NotFoundException, ForbiddenException, BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { IsEmail, IsEnum, IsOptional, IsString, Length } from 'class-validator';
import { Language, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.module';
import { JwtAuthGuard, CurrentUser, JwtPayload, validateAddressInput } from '../../common';
import { deletionBlocker } from '../../common/account-deletion';

// ─── USERS ─────────────────────────────────────────────────────────────

/**
 * The only profile fields a user may change about themselves (website, Partner App and
 * Customer App send name/email/language). The global ValidationPipe (whitelist: true) strips
 * everything else — role, walletBalance, phone, isBlocked, isVerified, referralCode, otp*,
 * nested relation writes — which `body: any` previously passed straight to Prisma.
 */
export class UpdateProfileDto {
  @IsOptional() @IsString() @Length(1, 100) name?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsEnum(Language) language?: Language;
}

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService) {}

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { addresses: true, membership: { include: { plan: true } }, city: true },
    });
    if (!user) throw new NotFoundException('User not found');
    const { otpCode, otpExpiresAt, ...safe } = user;
    return safe;
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    // Built field by field (not spread) so this stays safe even if called without the pipe.
    const data: Prisma.UserUpdateInput = {};
    if (dto?.name !== undefined) {
      const name = String(dto.name).trim();
      if (!name) throw new BadRequestException('Name cannot be empty');
      data.name = name;
    }
    if (dto?.email !== undefined) data.email = String(dto.email).trim();
    if (dto?.language !== undefined) data.language = dto.language;
    return this.prisma.user.update({
      where: { id: userId },
      data,
      select: { id: true, name: true, phone: true, email: true, role: true, language: true, avatarUrl: true, cityId: true },
    });
  }

  async addAddress(userId: string, data: any) {
    validateAddressInput(data);
    if (data.isDefault) {
      await this.prisma.address.updateMany({ where: { userId }, data: { isDefault: false } });
    }
    // Validate coords if provided; reject 0,0 placeholder
    const lat = parseFloat(data.latitude) || 0;
    const lng = parseFloat(data.longitude) || 0;
    const validCoords = lat !== 0 && lng !== 0 && lat >= 6.5 && lat <= 37.6 && lng >= 68.1 && lng <= 97.4;
    return this.prisma.address.create({
      data: {
        userId,
        label:          data.label          || 'Home',
        fullAddress:    data.fullAddress     || '',
        area:           data.area            || '',
        landmark:       data.landmark        || '',
        city:           data.city            || '',
        state:          data.state           || '',
        country:        data.country         || 'India',
        pincode:        data.pincode         || '',
        latitude:       validCoords ? lat : 0,
        longitude:      validCoords ? lng : 0,
        accuracy:       data.accuracy        || null,
        locationSource: data.locationSource  || 'MANUAL',
        capturedAt:     data.capturedAt ? new Date(data.capturedAt) : null,
        placeId:          data.placeId          || null,
        formattedAddress: data.formattedAddress || null,
        isDefault:      data.isDefault       || false,
      },
    });
  }

  async listAddresses(userId: string) {
    return this.prisma.address.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async deleteAddress(userId: string, addressId: string) {
    await this.prisma.address.deleteMany({ where: { id: addressId, userId } });
    return { deleted: true };
  }

  async updateAddress(userId: string, addressId: string, data: any) {
    const existing = await this.prisma.address.findFirst({ where: { id: addressId, userId } });
    if (!existing) throw new NotFoundException('Address not found');
    validateAddressInput(data, { partial: true });
    if (data.isDefault) {
      await this.prisma.address.updateMany({ where: { userId }, data: { isDefault: false } });
    }
    const lat = data.latitude !== undefined ? parseFloat(data.latitude) : undefined;
    const lng = data.longitude !== undefined ? parseFloat(data.longitude) : undefined;
    const validCoords = lat !== undefined && lng !== undefined
      && lat !== 0 && lng !== 0 && lat >= 6.5 && lat <= 37.6 && lng >= 68.1 && lng <= 97.4;
    return this.prisma.address.update({
      where: { id: addressId },
      data: {
        ...(data.label !== undefined ? { label: data.label } : {}),
        ...(data.fullAddress !== undefined ? { fullAddress: data.fullAddress } : {}),
        ...(data.area !== undefined ? { area: data.area } : {}),
        ...(data.landmark !== undefined ? { landmark: data.landmark } : {}),
        ...(data.city !== undefined ? { city: data.city } : {}),
        ...(data.state !== undefined ? { state: data.state } : {}),
        ...(data.country !== undefined ? { country: data.country } : {}),
        ...(data.pincode !== undefined ? { pincode: data.pincode } : {}),
        ...(validCoords ? { latitude: lat, longitude: lng } : {}),
        ...(data.accuracy !== undefined ? { accuracy: data.accuracy } : {}),
        ...(data.locationSource !== undefined ? { locationSource: data.locationSource } : {}),
        ...(data.placeId !== undefined ? { placeId: data.placeId } : {}),
        ...(data.formattedAddress !== undefined ? { formattedAddress: data.formattedAddress } : {}),
        ...(data.isDefault !== undefined ? { isDefault: data.isDefault } : {}),
      },
    });
  }

  async setDefaultAddress(userId: string, addressId: string) {
    const existing = await this.prisma.address.findFirst({ where: { id: addressId, userId } });
    if (!existing) throw new NotFoundException('Address not found');
    await this.prisma.address.updateMany({ where: { userId }, data: { isDefault: false } });
    return this.prisma.address.update({ where: { id: addressId }, data: { isDefault: true } });
  }
}

/**
 * "Delete my account" (Google Play requirement): queues a CUSTOMER DeleteRequest for a SUPER_ADMIN
 * (Admin → Delete Requests) and signs the account out everywhere. Approval erases the personal data
 * (see common/account-deletion.ts); orders and invoices are kept as the law requires.
 */
@Injectable()
export class AccountDeletionService {
  constructor(private prisma: PrismaService) {}

  async request(userId: string, reason?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, name: true, phone: true } });
    if (!user) throw new NotFoundException('Account not found');
    if (user.role !== 'CUSTOMER') throw new ForbiddenException('Partner, seller and staff accounts are closed through Remont support.');
    const pending = await this.prisma.deleteRequest.findFirst({ where: { targetType: 'CUSTOMER' as any, targetId: userId, status: 'PENDING' } });
    if (pending) return this.view(pending);
    const blocker = await deletionBlocker(this.prisma, userId);
    if (blocker) throw new BadRequestException(blocker);
    const created = await this.prisma.deleteRequest.create({
      data: {
        targetType: 'CUSTOMER' as any, targetId: userId, targetLabel: `${user.name || 'Customer'} (${user.phone})`,
        reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : null, requestedBy: userId,
      },
    });
    // Signed out on every device now; the account is erased when the request is approved.
    await this.prisma.refreshSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    return this.view(created);
  }

  async status(userId: string) {
    const r = await this.prisma.deleteRequest.findFirst({ where: { targetType: 'CUSTOMER' as any, targetId: userId }, orderBy: { createdAt: 'desc' } });
    return r ? this.view(r) : { status: 'NONE' };
  }

  private view(r: { id: string; status: string; createdAt: Date }) {
    return { id: r.id, status: r.status, requestedAt: r.createdAt };
  }
}

@ApiTags('Users')
@ApiBearerAuth() @UseGuards(JwtAuthGuard)
@Controller('users')
export class UsersController {
  constructor(private users: UsersService, private deletion: AccountDeletionService) {}
  @Post('me/delete-request') requestDeletion(@CurrentUser() u: JwtPayload, @Body() body: { reason?: string }) { return this.deletion.request(u.sub, body?.reason); }
  @Get('me/delete-request') deletionStatus(@CurrentUser() u: JwtPayload) { return this.deletion.status(u.sub); }
  @Get('me') me(@CurrentUser() u: JwtPayload) { return this.users.getProfile(u.sub); }
  @Patch('me') update(@CurrentUser() u: JwtPayload, @Body() body: UpdateProfileDto) { return this.users.updateProfile(u.sub, body); }
  @Get('me/addresses') addresses(@CurrentUser() u: JwtPayload) { return this.users.listAddresses(u.sub); }
  @Post('me/addresses') addAddr(@CurrentUser() u: JwtPayload, @Body() body: any) { return this.users.addAddress(u.sub, body); }
  @Patch('me/addresses/:id') updateAddr(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Body() body: any) { return this.users.updateAddress(u.sub, id, body); }
  @Patch('me/addresses/:id/default') setDefaultAddr(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.users.setDefaultAddress(u.sub, id); }
  @Delete('me/addresses/:id') delAddr(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.users.deleteAddress(u.sub, id); }
}

@Module({
  controllers: [UsersController],
  providers: [UsersService, AccountDeletionService],
  exports: [UsersService],
})
export class UsersModule {}
