import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { TwoFactorWithdrawalService } from '../twoFactorWithdrawalService';
import { UserModel } from '../../models/users';
import { is2FAEnabled, verifyTOTPToken } from '../../auth/2fa';
import { pool } from '../../config/database';
import bcrypt from 'bcrypt';
import { twoFactorRateLimiter } from '../twoFactorRateLimiter';

// Mock dependencies
jest.mock('../../models/users');
jest.mock('../../auth/2fa');
jest.mock('../twoFactorRateLimiter', () => ({
  twoFactorRateLimiter: {
    isLocked: jest.fn().mockResolvedValue(false),
    incrementFailures: jest.fn().mockResolvedValue(1),
    resetFailures: jest.fn().mockResolvedValue(undefined),
    getLockoutTimeRemaining: jest.fn().mockResolvedValue(3600),
  },
  TWO_FACTOR_MAX_ATTEMPTS: 5,
  TWO_FACTOR_LOCKOUT_DURATION_MINUTES: 60,
}));
jest.mock('../../config/database', () => ({
  pool: {
    connect: jest.fn(),
  },
}));
jest.mock('bcrypt', () => ({
  __esModule: true,
  default: {
    compare: jest.fn(),
  },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

describe('TwoFactorWithdrawalService', () => {
  let service: TwoFactorWithdrawalService;
  let mockUserModel: jest.Mocked<UserModel>;

  const mockUser = {
    id: 'user-123',
    mandatory2FAWithdrawals: true,
    two_factor_secret: 'secret123',
    two_factor_enabled: true,
    two_factor_verified: true
  };

  const mockUserWithoutMandatory = {
    ...mockUser,
    mandatory2FAWithdrawals: false
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(twoFactorRateLimiter.isLocked).mockResolvedValue(false);
    jest.mocked(twoFactorRateLimiter.incrementFailures).mockResolvedValue(1);
    jest.mocked(twoFactorRateLimiter.resetFailures).mockResolvedValue(undefined);
    jest.mocked(twoFactorRateLimiter.getLockoutTimeRemaining).mockResolvedValue(3600);
    mockUserModel = new UserModel() as jest.Mocked<UserModel>;
    service = new TwoFactorWithdrawalService();
    (service as any).userModel = mockUserModel;
  });

  describe('requires2FAForWithdrawal', () => {
    it('should return true when user has mandatory 2FA withdrawals enabled', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);

      const result = await service.requires2FAForWithdrawal('user-123');

      expect(result).toBe(true);
      expect(mockUserModel.findById).toHaveBeenCalledWith('user-123');
    });

    it('should still require 2FA when the withdrawal preference is disabled', async () => {
      mockUserModel.findById.mockResolvedValue(mockUserWithoutMandatory);

      const result = await service.requires2FAForWithdrawal('user-123');

      expect(result).toBe(true);
    });

    it('should throw error when user not found', async () => {
      mockUserModel.findById.mockResolvedValue(null);

      await expect(service.requires2FAForWithdrawal('user-123'))
        .rejects
        .toThrow('User not found');
    });
  });

  describe('verifyWithdrawal2FA', () => {
    beforeEach(() => {
      (is2FAEnabled as jest.Mock).mockReturnValue(true);
      (verifyTOTPToken as jest.Mock).mockReturnValue(true);
    });

    it('should return error when user not found', async () => {
      mockUserModel.findById.mockResolvedValue(null);

      const result = await service.verifyWithdrawal2FA({
        userId: 'user-123',
        token: '123456'
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('User not found');
    });

    it('should return error when 2FA not enabled', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);
      (is2FAEnabled as jest.Mock).mockReturnValue(false);

      const result = await service.verifyWithdrawal2FA({
        userId: 'user-123',
        token: '123456'
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('2FA not enabled for user');
    });

    it('should verify 2FA even when mandatory withdrawal preference is disabled', async () => {
      mockUserModel.findById.mockResolvedValue(mockUserWithoutMandatory);

      const result = await service.verifyWithdrawal2FA({
        userId: 'user-123',
        token: '123456'
      });

      expect(result.success).toBe(true);
      expect(result.method).toBe('totp');
      expect(twoFactorRateLimiter.resetFailures).toHaveBeenCalledWith('user-123');
    });

    it('should successfully verify with TOTP token', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);

      const result = await service.verifyWithdrawal2FA({
        userId: 'user-123',
        token: '123456'
      });

      expect(result.success).toBe(true);
      expect(result.method).toBe('totp');
    });

    it('should successfully verify with backup code', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);
      (verifyTOTPToken as jest.Mock).mockReturnValue(false);

      // Mock backup code verification
      const mockClient = {
        query: jest.fn()
          .mockResolvedValueOnce({
            rows: [{
              id: 'backup-123',
              code_hash: '$2b$10$hashedcode'
            }]
          })
          .mockResolvedValueOnce({ rows: [] }),
        release: jest.fn(),
      };
      (pool.connect as jest.Mock).mockResolvedValue(mockClient);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      const result = await service.verifyWithdrawal2FA({
        userId: 'user-123',
        backupCode: 'ABC123DEF'
      });

      expect(result.success).toBe(true);
      expect(result.method).toBe('backup');
    });

    it('should return error when neither token nor backup code provided', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);

      const result = await service.verifyWithdrawal2FA({
        userId: 'user-123'
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid 2FA token or backup code');
    });

    it('should track failed attempts and block verification after five failures', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);
      (verifyTOTPToken as jest.Mock).mockReturnValue(false);
      let failedAttempts = 0;
      jest.mocked(twoFactorRateLimiter.isLocked).mockImplementation(
        async () => failedAttempts >= 5,
      );
      jest.mocked(twoFactorRateLimiter.incrementFailures).mockImplementation(
        async () => ++failedAttempts,
      );

      for (let attempt = 0; attempt < 5; attempt++) {
        const result = await service.verifyHighRiskOperation2FA({
          userId: 'user-123',
          token: '000000',
        });
        expect(result.success).toBe(false);
      }

      const lockedResult = await service.verifyHighRiskOperation2FA({
        userId: 'user-123',
        token: '000000',
      });

      expect(lockedResult.error).toContain('locked');
      expect(lockedResult.error).toContain('60 minutes');
      expect(verifyTOTPToken).toHaveBeenCalledTimes(5);
      expect(twoFactorRateLimiter.incrementFailures).toHaveBeenCalledTimes(5);
    });
  });

  describe('updateMandatory2FAWithdrawals', () => {
    it('should successfully update preference when enabling', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);
      mockUserModel.updateMandatory2FAWithdrawals.mockResolvedValue();

      await service.updateMandatory2FAWithdrawals('user-123', true);

      expect(mockUserModel.updateMandatory2FAWithdrawals)
        .toHaveBeenCalledWith('user-123', true);
    });

    it('should throw error when enabling without 2FA enabled', async () => {
      const userWithout2FA = { ...mockUser, two_factor_enabled: false };
      mockUserModel.findById.mockResolvedValue(userWithout2FA);
      (is2FAEnabled as jest.Mock).mockReturnValue(false);

      await expect(service.updateMandatory2FAWithdrawals('user-123', true))
        .rejects
        .toThrow('Cannot enable mandatory 2FA withdrawals without 2FA being enabled');
    });

    it('should prevent disabling mandatory 2FA for withdrawals', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);

      await expect(service.updateMandatory2FAWithdrawals('user-123', false))
        .rejects
        .toThrow('2FA is required for all withdrawals and cannot be disabled');

      expect(mockUserModel.updateMandatory2FAWithdrawals)
        .not.toHaveBeenCalled();
    });
  });

  describe('getWithdrawal2FASettings', () => {
    it('should return correct settings for user with 2FA enabled', async () => {
      mockUserModel.findById.mockResolvedValue(mockUser);
      (is2FAEnabled as jest.Mock).mockReturnValue(true);

      const result = await service.getWithdrawal2FASettings('user-123');

      expect(result).toEqual({
        mandatory2FAWithdrawals: true,
        has2FAEnabled: true,
        canEnableMandatory: true
      });
    });

    it('should return correct settings for user without 2FA', async () => {
      const userWithout2FA = {
        ...mockUserWithoutMandatory,
        two_factor_enabled: false,
      };
      mockUserModel.findById.mockResolvedValue(userWithout2FA);
      (is2FAEnabled as jest.Mock).mockReturnValue(false);

      const result = await service.getWithdrawal2FASettings('user-123');

      expect(result).toEqual({
        mandatory2FAWithdrawals: true,
        has2FAEnabled: false,
        canEnableMandatory: false
      });
    });
  });
});