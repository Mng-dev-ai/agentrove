# Revision ID: d1f3a5c7e9b2
# Revises: c8e2f4a6b0d1
# Create Date: 2026-12-04 00:00:00.000000

from typing import Sequence

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "d1f3a5c7e9b2"
down_revision: str | None = "c8e2f4a6b0d1"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "user_settings",
        sa.Column("disabled_providers", sa.JSON(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("user_settings", "disabled_providers")
