# Revision ID: b4d6f8a0c2e4
# Revises: a3c5e7f9b1d2
# Create Date: 2026-12-04 00:00:00.000000

from typing import Sequence

from alembic import op
import sqlalchemy as sa
from app.db.types import UTCDateTime

# revision identifiers, used by Alembic.
revision: str = "b4d6f8a0c2e4"
down_revision: str | None = "a3c5e7f9b1d2"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("chats", sa.Column("archived_at", UTCDateTime(), nullable=True))


def downgrade() -> None:
    op.drop_column("chats", "archived_at")
