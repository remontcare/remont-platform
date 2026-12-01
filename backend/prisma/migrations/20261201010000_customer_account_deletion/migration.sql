-- A customer's own in-app "Delete my account" request (Google Play requirement). Additive.
ALTER TYPE "DeleteTargetType" ADD VALUE IF NOT EXISTS 'CUSTOMER';
