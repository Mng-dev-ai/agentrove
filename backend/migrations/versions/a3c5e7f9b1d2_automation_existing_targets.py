"""add existing chat and channel targets to automations

Revision ID: a3c5e7f9b1d2
Revises: e7a9c3d5f1b2
"""

from alembic import op
import sqlalchemy as sa

from app.db.types import GUID

revision = "a3c5e7f9b1d2"
down_revision = "e7a9c3d5f1b2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("automations", sa.Column("chat_id", GUID(), nullable=True))
    op.add_column("automations", sa.Column("channel_id", GUID(), nullable=True))


def downgrade() -> None:
    # Without the targets these rows would start a new chat on the next tick.
    op.execute(
        "DELETE FROM automations WHERE chat_id IS NOT NULL OR channel_id IS NOT NULL"
    )
    op.drop_column("automations", "channel_id")
    op.drop_column("automations", "chat_id")
