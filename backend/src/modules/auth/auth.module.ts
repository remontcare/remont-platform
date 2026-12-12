import {
  Module, Injectable, Controller, Post, Get, Body, Req, Res, UseGuards, BadRequestException, UnauthorizedException, Logger,
} from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule, PassportStrategy } from '@nestjs/passport';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, IsPhoneNumber, IsOptional, IsEnum, IsEmail, Length } from 'class-validator';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { createHash, randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { UserRole, Language, Platform, AuthAction } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.module';
import { JwtAuthGuard, Public, CurrentUser, JwtPayload, generateOtp } from '../../common';
import { WhatsappService, WhatsappModule } from '../whatsapp/whatsapp.module';
import { reviewTestConfig, isReviewTestPhone, REVIEW_TEST_NAME, REVIEW_DEMO_ADDRESS } from '../../common/review-account';
import {
  cookieNameFor, readRefreshCookie, setRefreshCookie, clearRefreshCookie, jwtExpiry, REFRESH_COOKIE,
} from './refresh-cookie';
import { RotationGrace, IssuedPair } from './rotation-grace';

// Roles a caller may request for a brand-new account through the public OTP
// endpoint. ADMIN/SUPER_ADMIN/DELIVERY_PARTNER/CORPORATE_USER/CRM_AGENT can
// only be granted by a SUPER_ADMIN via PATCH admin/users/:id/role — closes
// the self-provisioning hole this endpoint previously had.
const SELF_SIGNUP_ROLES: UserRole[] = [UserRole.CUSTOMER, UserRole.SERVICE_VENDOR, UserRole.PRODUCT_VENDOR];
/**
 * Whether the shared test login code (DEV_OTP_OVERRIDE) may be used for this phone. Never in
 * production — not even for a listed number (an admin account must log in with a real OTP).
 * Outside production it works for any number (local development).
 */
export function devOtpAllowedFor(phone: string, env: Record<string, string | undefined> = process.env): boolean {
  if (!env.DEV_OTP_OVERRIDE) return false;
  return env.NODE_ENV !== 'production';
}

const OTP_TTL_SECONDS = 5 * 60;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_ATTEMPTS = 5;

// ─── DTOs ───
export class SendOtpDto {
  @IsString() @IsPhoneNumber('IN') phone: string;
  @IsOptional() @IsEnum(UserRole) role?: UserRole;
  @IsOptional() @IsEnum(Platform) platform?: Platform;
}
export class VerifyOtpDto {
  @IsString() @IsPhoneNumber('IN') phone: string;
  @IsString() @Length(4, 6) otp: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsEnum(Language) language?: Language;
  @IsOptional() @IsEnum(UserRole) role?: UserRole;
  @IsOptional() @IsEnum(Platform) platform?: Platform;
}
// refreshToken is optional: the website sends it in the httpOnly cookie instead (see refresh-cookie.ts).
export class RefreshTokenDto {
  @IsOptional() @IsString() refreshToken?: string;
}
export class LogoutDto {
  @IsOptional() @IsString() refreshToken?: string;
}

// ─── JWT Strategy ───
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: process.env.JWT_SECRET!,
    });
  }
  async validate(payload: JwtPayload) {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, phone: true, role: true, isVerified: true, name: true, isBlocked: true },
    });
    if (!user || !user.isVerified) throw new UnauthorizedException();
    if (user.isBlocked) throw new UnauthorizedException('Account suspended');
    return { sub: user.id, phone: user.phone, role: user.role, name: user.name };
  }
}

function clientIp(req: Request): string | undefined {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.ip;
}

// ─── Service ───
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly grace = new RotationGrace();
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private whatsapp: WhatsappService,
  ) {}

  async sendOtp(dto: SendOtpDto, req: Request) {
    const existing = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (existing?.otpLastSentAt) {
      const elapsedSeconds = (Date.now() - existing.otpLastSentAt.getTime()) / 1000;
      if (elapsedSeconds < OTP_RESEND_COOLDOWN_SECONDS) {
        throw new BadRequestException(
          `Please wait ${Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - elapsedSeconds)}s before requesting another OTP`,
        );
      }
    }

    // Google Play review login (common/review-account.ts): that one number gets the configured
    // code and nothing is sent; every other number gets a fresh random OTP on WhatsApp as before.
    const review = isReviewTestPhone(dto.phone) ? reviewTestConfig() : null;
    const otp = review ? review.otp : generateOtp();
    const now = new Date();
    const otpExpiresAt = new Date(now.getTime() + OTP_TTL_SECONDS * 1000);
    const requestedRole = !review && dto.role && SELF_SIGNUP_ROLES.includes(dto.role) ? dto.role : undefined;

    const user = await this.prisma.user.upsert({
      where: { phone: dto.phone },
      update: { otpCode: otp, otpExpiresAt, otpAttempts: 0, otpLastSentAt: now },
      create: {
        phone: dto.phone,
        name: review ? REVIEW_TEST_NAME : 'New User',
        role: requestedRole || UserRole.CUSTOMER,
        otpCode: otp,
        otpExpiresAt,
        otpAttempts: 0,
        otpLastSentAt: now,
        isVerified: false,
      },
    });

    if (review) {
      await this.ensureReviewAccount(user.id, user.name);
    } else {
      try {
        await this.whatsapp.sendOtp(dto.phone, otp);
      } catch (e) {
        this.logger.warn(`OTP send failed for ${dto.phone}: ${e.message}`);
      }
    }

    if (process.env.NODE_ENV !== 'production') {
      this.logger.debug(`🔑 OTP for ${dto.phone}: ${otp}`);
    }

    await this.prisma.loginHistory.create({
      data: {
        userId: user.id, phone: dto.phone, role: user.role,
        platform: dto.platform || Platform.WEB, action: AuthAction.SEND_OTP,
        success: true, ip: clientIp(req), userAgent: req.headers['user-agent'],
      },
    });

    return { message: 'OTP sent', phone: dto.phone, expiresInSeconds: OTP_TTL_SECONDS, isNewUser: !user.isVerified };
  }

  async verifyOtp(dto: VerifyOtpDto, req: Request) {
    const platform = dto.platform || Platform.WEB;
    const logFailure = async (userId: string | undefined, role: UserRole | undefined, reason: string) => {
      await this.prisma.loginHistory.create({
        data: {
          userId, phone: dto.phone, role, platform, action: AuthAction.VERIFY_OTP,
          success: false, failureReason: reason, ip: clientIp(req), userAgent: req.headers['user-agent'],
        },
      });
    };

    const user = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (!user) {
      await logFailure(undefined, undefined, 'Phone not registered');
      throw new BadRequestException('Phone not registered');
    }
    if (!user.otpCode || !user.otpExpiresAt) {
      await logFailure(user.id, user.role, 'No OTP requested');
      throw new BadRequestException('No OTP requested');
    }

    // Real WhatsApp/SMS delivery isn't configured yet (no MSG91_AUTH_KEY on Railway), so a
    // fixed test code can be enabled via DEV_OTP_OVERRIDE env var. Still requires a prior
    // send-otp call (the check above), and still runs the real role-elevation logic below —
    // unlike the old frontend-only "1234 always works" shortcuts this replaces, which skipped
    // the backend (and role elevation) entirely. Never accepted in production (see devOtpAllowedFor).
    const devOtp = process.env.DEV_OTP_OVERRIDE;
    const isDevOtp = !!devOtp && dto.otp === devOtp && devOtpAllowedFor(dto.phone);
    if (!isDevOtp) {
      if (user.otpAttempts >= OTP_MAX_ATTEMPTS) {
        await logFailure(user.id, user.role, 'Too many attempts');
        throw new UnauthorizedException('Too many attempts — request a new OTP');
      }
      if (user.otpExpiresAt < new Date()) {
        await logFailure(user.id, user.role, 'OTP expired');
        throw new BadRequestException('OTP expired');
      }
      if (user.otpCode !== dto.otp) {
        const attempts = user.otpAttempts + 1;
        await this.prisma.user.update({
          where: { id: user.id },
          data: { otpAttempts: attempts, ...(attempts >= OTP_MAX_ATTEMPTS ? { otpCode: null } : {}) },
        });
        await logFailure(user.id, user.role, 'Invalid OTP');
        throw new UnauthorizedException('Invalid OTP');
      }
    }

    // Allow a plain CUSTOMER to be elevated to a vendor role on their own verified OTP request
    // (e.g. someone who browsed as a customer earlier and is now completing vendor registration).
    // Never touches ADMIN/SUPER_ADMIN accounts or downgrades an existing vendor.
    const ELEVATABLE_ROLES: UserRole[] = [UserRole.SERVICE_VENDOR, UserRole.PRODUCT_VENDOR];
    // The Play review demo account always stays a customer (it must never receive real jobs).
    const roleUpgrade = dto.role && user.role === UserRole.CUSTOMER && ELEVATABLE_ROLES.includes(dto.role)
      && !isReviewTestPhone(user.phone)
      ? dto.role : undefined;

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        isVerified: true,
        otpCode: null,
        otpExpiresAt: null,
        otpAttempts: 0,
        lastLoginAt: new Date(),
        ...(dto.name && user.name === 'New User' ? { name: dto.name } : {}),
        ...(dto.email ? { email: dto.email } : {}),
        ...(dto.language ? { language: dto.language } : {}),
        ...(roleUpgrade ? { role: roleUpgrade } : {}),
      },
    });

    const tokens = await this.issueTokens(updated.id, updated.phone, updated.role, platform, req);

    await this.prisma.loginHistory.create({
      data: {
        userId: updated.id, phone: updated.phone, role: updated.role, platform,
        action: AuthAction.VERIFY_OTP, success: true, ip: clientIp(req), userAgent: req.headers['user-agent'],
      },
    });

    return {
      user: {
        id: updated.id, name: updated.name, phone: updated.phone, email: updated.email,
        role: updated.role, language: updated.language, walletBalance: updated.walletBalance,
      },
      ...tokens,
    };
  }

  /** The review demo account: named "Google Reviewer", with one demo address in Bhopal. */
  private async ensureReviewAccount(userId: string, name: string) {
    if (!name || name === 'New User') {
      await this.prisma.user.update({ where: { id: userId }, data: { name: REVIEW_TEST_NAME } });
    }
    const hasAddress = await this.prisma.address.count({ where: { userId } });
    if (!hasAddress) await this.prisma.address.create({ data: { userId, ...REVIEW_DEMO_ADDRESS } });
  }

  async refresh(refreshToken: string, req: Request) {
    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(refreshToken, { secret: process.env.JWT_REFRESH_SECRET! });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const session = await this.prisma.refreshSession.findUnique({ where: { tokenId: payload.jti } });
    const tokenHash = createHash('sha256').update(refreshToken).digest('hex');
    if (!session || session.expiresAt < new Date() || session.tokenHash !== tokenHash) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Same token again within 30 s of its rotation (another tab / a parallel request): hand back
    // the pair that rotation produced, as long as that new session is still live.
    const recent = this.grace.get(session.tokenId);
    if (recent) {
      const pair = await recent.pair;
      const next = await this.prisma.refreshSession.findUnique({ where: { tokenId: await recent.newTokenId } });
      if (!next || next.revokedAt || next.expiresAt < new Date()) throw new UnauthorizedException('Invalid refresh token');
      return pair;
    }
    if (session.revokedAt) throw new UnauthorizedException('Invalid refresh token');

    // Registered synchronously (no await between the check above and here), so a parallel call
    // for the same token waits for this rotation instead of starting a second one.
    return this.grace.start(session.tokenId, async () => {
      const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
      if (!user) throw new UnauthorizedException();
      const revoked = await this.prisma.refreshSession.updateMany({
        where: { id: session.id, revokedAt: null }, data: { revokedAt: new Date() },
      });
      if (revoked.count === 0) throw new UnauthorizedException('Invalid refresh token');
      return this.issueTokensWithId(user.id, user.phone, user.role, session.platform, req);
    });
  }

  async logout(refreshToken: string) {
    let jti: string | undefined;
    try {
      const payload = await this.jwt.verifyAsync(refreshToken, { secret: process.env.JWT_REFRESH_SECRET! });
      jti = payload.jti;
    } catch {
      // Still allow logging out an already-expired/invalid token — best-effort decode.
      const decoded: any = this.jwt.decode(refreshToken);
      jti = decoded?.jti;
    }
    if (!jti) return { message: 'Logged out' };

    await this.prisma.refreshSession.updateMany({
      where: { tokenId: jti, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { message: 'Logged out' };
  }

  async logoutAll(userId: string) {
    const result = await this.prisma.refreshSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { message: 'Logged out from all devices', sessionsRevoked: result.count };
  }

  async listSessions(userId: string) {
    return this.prisma.refreshSession.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, platform: true, deviceInfo: true, ip: true, userAgent: true, createdAt: true, expiresAt: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  private async issueTokens(userId: string, phone: string, role: UserRole, platform: Platform, req: Request) {
    return (await this.issueTokensWithId(userId, phone, role, platform, req)).pair;
  }

  private async issueTokensWithId(
    userId: string, phone: string, role: UserRole, platform: Platform, req: Request,
  ): Promise<{ pair: IssuedPair; newTokenId: string }> {
    const jti = randomUUID();
    const payload = { sub: userId, phone, role };
    const accessToken = await this.jwt.signAsync(payload);
    const refreshToken = await this.jwt.signAsync({ ...payload, jti }, {
      secret: process.env.JWT_REFRESH_SECRET!,
      expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d',
    });

    const decoded: any = this.jwt.decode(refreshToken);
    const tokenHash = createHash('sha256').update(refreshToken).digest('hex');

    await this.prisma.refreshSession.create({
      data: {
        userId, tokenId: jti, tokenHash, platform,
        ip: clientIp(req), userAgent: req.headers['user-agent'],
        expiresAt: new Date(decoded.exp * 1000),
      },
    });

    return { pair: { accessToken, refreshToken, tokenType: 'Bearer' }, newTokenId: jti };
  }
}

/**
 * Website (cookie mode): move the refresh token from the JSON body into the httpOnly cookie.
 * Apps (no X-Remont-Session header): body unchanged.
 */
export function deliverRefreshToken<T extends { refreshToken?: string }>(req: Request, res: Response, body: T): T {
  const name = cookieNameFor(req);
  if (!name || !body.refreshToken) return body;
  setRefreshCookie(res, body.refreshToken, jwtExpiry(body.refreshToken), name);
  const { refreshToken: _omit, ...rest } = body;
  return rest as T;
}

// ─── Controller ───
@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Throttle({ default: { limit: 5, ttl: 60_000 } }) @Post('send-otp')
  sendOtp(@Body() dto: SendOtpDto, @Req() req: Request) { return this.auth.sendOtp(dto, req); }

  @Public() @Throttle({ default: { limit: 5, ttl: 60_000 } }) @Post('verify-otp')
  async verifyOtp(@Body() dto: VerifyOtpDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return deliverRefreshToken(req, res, await this.auth.verifyOtp(dto, req));
  }

  // Body token first (apps, and a website visitor's one-time move from localStorage to the
  // cookie), else the cookie. A refused cookie is cleared so the browser stops sending it.
  @Public() @Post('refresh')
  async refresh(@Body() dto: RefreshTokenDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = dto.refreshToken || readRefreshCookie(req);
    if (!token) throw new UnauthorizedException('No refresh token');
    try {
      return deliverRefreshToken(req, res, await this.auth.refresh(token, req));
    } catch (err) {
      const name = cookieNameFor(req);
      if (err instanceof UnauthorizedException && name) clearRefreshCookie(res, name);
      throw err;
    }
  }

  @Public() @Post('logout')
  async logout(@Body() dto: LogoutDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = dto.refreshToken || readRefreshCookie(req);
    clearRefreshCookie(res, cookieNameFor(req) ?? REFRESH_COOKIE);
    return token ? this.auth.logout(token) : { message: 'Logged out' };
  }

  @UseGuards(JwtAuthGuard) @ApiBearerAuth() @Post('logout-all')
  logoutAll(@CurrentUser() user: JwtPayload) { return this.auth.logoutAll(user.sub); }

  @UseGuards(JwtAuthGuard) @ApiBearerAuth() @Get('sessions')
  sessions(@CurrentUser() user: JwtPayload) { return this.auth.listSessions(user.sub); }

  @UseGuards(JwtAuthGuard) @ApiBearerAuth() @Get('me')
  me(@CurrentUser() user: JwtPayload) { return user; }
}

// ─── Module ───
@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: process.env.JWT_SECRET!,
        signOptions: { expiresIn: process.env.JWT_EXPIRES_IN || '7d' },
      }),
    }),
    WhatsappModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtStrategy],
  exports: [AuthService, JwtModule],
})
export class AuthModule {}
