"""Remember the fast-mode choice of the last chat turn."""

from alembic import op
import sqlalchemy as sa

revision = "7d549aa393bc"
down_revision = "e2a4c6e8f0b1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "chats",
        sa.Column("last_fast_mode", sa.Boolean(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("chats", "last_fast_mode")
