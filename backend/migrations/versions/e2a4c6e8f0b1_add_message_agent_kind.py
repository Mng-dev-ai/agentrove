"""add messages.agent_kind and backfill it for assistant messages

Revision ID: e2a4c6e8f0b1
Revises: a9b8c7d6e5f4
"""

from alembic import op
import sqlalchemy as sa

revision = "e2a4c6e8f0b1"
down_revision = "a9b8c7d6e5f4"
branch_labels = None
depends_on = None

# Every model id these kinds ever shipped carries the prefix.
PREFIX_KINDS = {
    "opencode:": "opencode",
    "antigravity:": "antigravity",
    "copilot:": "copilot",
    "grok:": "grok",
    "cursor:": "cursor",
}
# Frozen: the catalog drops removed models, so this can't read app.catalog.
BARE_MODEL_KINDS = {
    "claude-fable-5": "claude",
    "claude-fable-5-1": "claude",
    "claude-fable-5-2": "claude",
    "claude-haiku-5-5": "claude",
    "claude-opus-5": "claude",
    "claude-opus-5-5": "claude",
    "claude-sonnet-5-5": "claude",
    "haiku": "claude",
    "opus": "claude",
    "sonnet": "claude",
    "gpt-5.1-codex-max": "codex",
    "gpt-5.1-codex-mini": "codex",
    "gpt-5.2": "codex",
    "gpt-5.2-codex": "codex",
    "gpt-5.3-codex": "codex",
    "gpt-5.4": "codex",
    "gpt-5.4-mini": "codex",
    "gpt-5.5": "codex",
    "gpt-5.6-luna": "codex",
    "gpt-5.6-sol": "codex",
    "gpt-5.6-terra": "codex",
    "gpt-6-astra": "codex",
    "gpt-6-luna": "codex",
    "gpt-6-sol": "codex",
    "gpt-6.1-sol": "codex",
    "gpt-6.1-terra": "codex",
    "gpt-6.2-astra": "codex",
    "gpt-6.2-sol": "codex",
}


def upgrade() -> None:
    op.add_column(
        "messages",
        sa.Column("agent_kind", sa.String(length=32), nullable=True),
    )
    bind = op.get_bind()
    for prefix, kind in PREFIX_KINDS.items():
        bind.execute(
            sa.text(
                "UPDATE messages SET agent_kind = :kind "
                "WHERE role = 'assistant' AND model_id LIKE :pattern"
            ),
            {"kind": kind, "pattern": prefix + "%"},
        )
    for model_id, kind in BARE_MODEL_KINDS.items():
        bind.execute(
            sa.text(
                "UPDATE messages SET agent_kind = :kind "
                "WHERE role = 'assistant' AND model_id = :model_id"
            ),
            {"kind": kind, "model_id": model_id},
        )


def downgrade() -> None:
    op.drop_column("messages", "agent_kind")
