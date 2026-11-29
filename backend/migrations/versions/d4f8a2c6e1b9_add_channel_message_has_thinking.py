"""add channel message has_thinking

Revision ID: d4f8a2c6e1b9
Revises: c9e1a3b5d7f2
"""

from alembic import op
import sqlalchemy as sa

revision = "d4f8a2c6e1b9"
down_revision = "c9e1a3b5d7f2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "channel_messages",
        sa.Column("has_thinking", sa.Boolean(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("channel_messages", "has_thinking")
