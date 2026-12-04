# Revision ID: c8e2f4a6b0d1
# Revises: b4d6f8a0c2e4
# Create Date: 2026-12-04 00:00:00.000000

from typing import Sequence

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "c8e2f4a6b0d1"
down_revision: str | None = "b4d6f8a0c2e4"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "user_settings",
        sa.Column("auto_archive_idle_days", sa.Integer(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("user_settings", "auto_archive_idle_days")
