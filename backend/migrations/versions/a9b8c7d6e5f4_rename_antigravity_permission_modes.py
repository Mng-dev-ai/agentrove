"""rename antigravity permission modes to the 1.5.29 names

Revision ID: a9b8c7d6e5f4
Revises: d1f3a5c7e9b2
"""

from alembic import op
import sqlalchemy as sa

from app.db.types import GUID

revision = "a9b8c7d6e5f4"
down_revision = "d1f3a5c7e9b2"
branch_labels = None
depends_on = None

# Only Antigravity used yolo and auto_edit, and only it uses accept-edits.
RENAMES = {"yolo": "bypassPermissions", "auto_edit": "accept-edits"}
ANTIGRAVITY_PREFIX = "antigravity:"
# (table, permission mode column, model id column)
COLUMNS = (
    ("chats", "last_permission_mode", "last_model_id"),
    ("automations", "permission_mode", "model_id"),
    ("channel_members", "permission_mode", "model_id"),
)

user_settings = sa.table(
    "user_settings",
    sa.column("id", GUID),
    sa.column("stream_actions", sa.JSON),
)


def rename(renames: dict[str, str], *, antigravity_only: bool) -> None:
    bind = op.get_bind()
    for table, mode_column, model_column in COLUMNS:
        scope = f" AND {model_column} LIKE :prefix" if antigravity_only else ""
        for old, new in renames.items():
            bind.execute(
                sa.text(
                    f"UPDATE {table} SET {mode_column} = :new "
                    f"WHERE {mode_column} = :old{scope}"
                ),
                {"old": old, "new": new, "prefix": ANTIGRAVITY_PREFIX + "%"},
            )

    def renamed(action: dict) -> str | None:
        if antigravity_only and not str(action.get("model_id", "")).startswith(
            ANTIGRAVITY_PREFIX
        ):
            return None
        return renames.get(action.get("permission_mode"))

    # JSON null decodes to None too, so SQL `IS NOT NULL` can't filter it.
    rows = bind.execute(
        sa.select(user_settings.c.id, user_settings.c.stream_actions)
    ).all()
    for row_id, actions in rows:
        if not actions or not any(renamed(a) for a in actions):
            continue
        bind.execute(
            user_settings.update()
            .where(user_settings.c.id == row_id)
            .values(
                stream_actions=[
                    {**a, "permission_mode": new} if (new := renamed(a)) else a
                    for a in actions
                ]
            )
        )


def upgrade() -> None:
    rename(RENAMES, antigravity_only=False)


def downgrade() -> None:
    # Claude also uses bypassPermissions, so only Antigravity rows go back.
    rename({new: old for old, new in RENAMES.items()}, antigravity_only=True)
