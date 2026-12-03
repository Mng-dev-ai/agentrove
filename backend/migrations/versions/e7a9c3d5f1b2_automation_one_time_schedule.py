"""make automation cron_expression nullable for one-time schedules

Revision ID: e7a9c3d5f1b2
Revises: d4f8a2c6e1b9
"""

from alembic import op
import sqlalchemy as sa

revision = "e7a9c3d5f1b2"
down_revision = "d4f8a2c6e1b9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("automations") as batch:
        batch.alter_column(
            "cron_expression", existing_type=sa.String(128), nullable=True
        )


def downgrade() -> None:
    op.execute("DELETE FROM automations WHERE cron_expression IS NULL")
    with op.batch_alter_table("automations") as batch:
        batch.alter_column(
            "cron_expression", existing_type=sa.String(128), nullable=False
        )
