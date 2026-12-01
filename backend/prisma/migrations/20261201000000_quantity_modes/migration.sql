-- Quantity system (measurement / stepper / fixed). Additive only: every column is nullable,
-- so existing services, categories, products, carts and orders behave exactly as before.

-- AlterTable
ALTER TABLE "ServiceCategory" ADD COLUMN IF NOT EXISTS "quantityMode" TEXT,
ADD COLUMN IF NOT EXISTS "unitType" TEXT,
ADD COLUMN IF NOT EXISTS "minQuantity" DECIMAL(12,3),
ADD COLUMN IF NOT EXISTS "maxQuantity" DECIMAL(12,3),
ADD COLUMN IF NOT EXISTS "allowDecimal" BOOLEAN,
ADD COLUMN IF NOT EXISTS "decimalPrecision" INTEGER,
ADD COLUMN IF NOT EXISTS "defaultQuantity" DECIMAL(12,3);

-- AlterTable
ALTER TABLE "Service" ADD COLUMN IF NOT EXISTS "quantityMode" TEXT,
ADD COLUMN IF NOT EXISTS "unitType" TEXT,
ADD COLUMN IF NOT EXISTS "minQuantity" DECIMAL(12,3),
ADD COLUMN IF NOT EXISTS "maxQuantity" DECIMAL(12,3),
ADD COLUMN IF NOT EXISTS "allowDecimal" BOOLEAN,
ADD COLUMN IF NOT EXISTS "decimalPrecision" INTEGER,
ADD COLUMN IF NOT EXISTS "defaultQuantity" DECIMAL(12,3);

-- AlterTable
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "maxOrderQuantity" INTEGER;

-- AlterTable
ALTER TABLE "OrderServiceItem" ADD COLUMN IF NOT EXISTS "measuredQuantity" DECIMAL(12,3),
ADD COLUMN IF NOT EXISTS "unitType" TEXT;
