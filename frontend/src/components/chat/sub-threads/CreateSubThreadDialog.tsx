import { useState, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Brain, Shield } from 'lucide-react';
import toast from 'react-hot-toast';
import { BaseModal } from '@/components/ui/shared/BaseModal/BaseModal';
import { ModalHeader } from '@/components/ui/shared/ModalHeader/ModalHeader';
import { DialogFooter } from '@/components/ui/shared/DialogFooter/DialogFooter';
import { Label } from '@/components/ui/primitives/Label/Label';
import { Dropdown } from '@/components/ui/primitives/Dropdown/Dropdown';
import { Select } from '@/components/ui/primitives/Select/Select';
import { Textarea } from '@/components/ui/primitives/Textarea/Textarea';
import { ModelSelector } from '@/components/chat/model-selector/ModelSelector';
import { SlashCommandsPanel } from '@/components/chat/message-input/SlashCommandsPanel';
import {
  coerceThinkingModeForAgent,
  getThinkingModesForAgent,
  type ThinkingModeOption,
} from '@/components/chat/thinking-mode-selector/thinkingModes';
import {
  MODES_BY_AGENT,
  coercePermissionModeForAgent,
  getPermissionModeOption,
} from '@/components/chat/permission-mode-selector/permissionModes';
import type { PermissionMode } from '@/store/chatSettingsStore';
import { resolveModelId, useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useSettingsForChatQuery } from '@/hooks/queries/useSettingsQueries';
import { useCreateSubThreadMutation } from '@/hooks/queries/useChatQueries';
import { useWorkspaceResourcesQuery } from '@/hooks/queries/useWorkspaceQueries';
import { useSlashCommandSuggestions } from '@/hooks/useSlashCommandSuggestions';
import { insertToken } from '@/utils/mentionParser';
import { isImeComposing } from '@/utils/keyboard';
import { EMPTY_BUILTIN_COMMANDS } from '@/config/constants';
import { useModelStore } from '@/store/modelStore';
import {
  useChatSettingsStore,
  DEFAULT_PERSONA,
  DEFAULT_PERMISSION_MODE,
} from '@/store/chatSettingsStore';
import { useAuthStore } from '@/store/authStore';
import { useChatMachineId } from '@/store/machineOrigin';
import type { Chat } from '@/types/chat.types';
import type { SlashCommand } from '@/types/ui.types';
import styles from './CreateSubThreadDialog.module.scss';

interface CreateSubThreadDialogProps {
  parentChat: Chat;
  onClose: () => void;
}

export function CreateSubThreadDialog({ parentChat, onClose }: CreateSubThreadDialogProps) {
  const navigate = useNavigate();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const machineId = useChatMachineId(parentChat.id);
  const { data: models = [] } = useModelsQuery({ enabled: isAuthenticated, machineId });
  // A sub-thread runs on the parent's instance — offer that instance's personas.
  const { data: settings } = useSettingsForChatQuery(parentChat.id, isAuthenticated);
  const personas = settings?.personas ?? [];

  const [selectedModelId, setSelectedModelId] = useState(() => resolveModelId(models, ''));
  const [personaName, setPersonaName] = useState(DEFAULT_PERSONA);
  const [message, setMessage] = useState('');
  const [thinkingMode, setThinkingMode] = useState<ThinkingModeOption>({
    value: 'high',
    label: 'High',
  });
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(DEFAULT_PERMISSION_MODE);

  const { data: workspaceResources } = useWorkspaceResourcesQuery(
    machineId,
    parentChat.workspace_id,
  );

  const selectedModel = models.find((m) => m.model_id === selectedModelId);
  const agentKind = selectedModel?.agent_kind ?? 'claude';
  const permissionModes = MODES_BY_AGENT[agentKind];
  const thinkingModes = getThinkingModesForAgent(agentKind, selectedModel);
  const effectivePermissionMode = coercePermissionModeForAgent(permissionMode, agentKind);
  const selectedPermissionOption = getPermissionModeOption(permissionMode, agentKind);
  const effectiveThinkingMode = coerceThinkingModeForAgent(
    thinkingMode.value,
    agentKind,
    selectedModel,
  );
  const selectedThinkingOption =
    thinkingModes.find((mode) => mode.value === effectiveThinkingMode) ?? thinkingModes[0];

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [cursorPosition, setCursorPosition] = useState(0);

  const handleCursorChange = useCallback((e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    setCursorPosition(e.currentTarget.selectionStart);
  }, []);

  const handleSlashCommandSelect = useCallback(
    (command: SlashCommand, startPos: number, endPos: number) => {
      const { text, cursor } = insertToken(message, command.value, startPos, endPos);
      setMessage(text);
      setTimeout(() => {
        const textarea = textareaRef.current;
        if (textarea) {
          textarea.focus();
          textarea.setSelectionRange(cursor, cursor);
        }
        setCursorPosition(cursor);
      }, 0);
    },
    [message],
  );

  const {
    filteredCommands,
    highlightedIndex,
    hasSuggestions,
    selectCommand,
    handleKeyDown: handleSlashKeyDown,
  } = useSlashCommandSuggestions({
    message,
    cursorPosition,
    onSelect: handleSlashCommandSelect,
    builtinSlashCommands: workspaceResources?.builtin_slash_commands ?? EMPTY_BUILTIN_COMMANDS,
    agentKind,
  });

  // Select first model when models load — ref-based check avoids extra render cycle
  const prevModelsRef = useRef(models);
  if (prevModelsRef.current !== models) {
    prevModelsRef.current = models;
    if (models.length > 0) {
      const next = resolveModelId(models, selectedModelId);
      if (next !== selectedModelId) setSelectedModelId(next);
    }
  }

  const createSubThread = useCreateSubThreadMutation(parentChat.id);

  const handleCreate = async () => {
    const trimmedMessage = message.trim();
    if (!selectedModelId?.trim()) {
      toast.error('Please select a model');
      return;
    }
    if (!trimmedMessage) {
      toast.error('Please enter an initial message');
      return;
    }

    try {
      const title = personaName !== DEFAULT_PERSONA ? personaName : trimmedMessage.slice(0, 80);
      const newChat = await createSubThread.mutateAsync({
        title,
        model_id: selectedModelId,
        workspace_id: parentChat.workspace_id,
        parent_chat_id: parentChat.id,
      });

      useModelStore.getState().selectModel(newChat.id, selectedModelId);
      const store = useChatSettingsStore.getState();
      store.setPersona(newChat.id, personaName);
      store.setPermissionMode(newChat.id, effectivePermissionMode);
      store.setThinkingMode(newChat.id, effectiveThinkingMode);

      onClose();
      navigate(`/chat/${newChat.id}`, { state: { initialPrompt: trimmedMessage } });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to create sub-thread');
    }
  };

  return (
    <BaseModal isOpen={true} onClose={onClose} size="sm" className={styles.dialog}>
      <ModalHeader
        title="New sub-thread"
        description={`From: ${parentChat.title}`}
        onClose={onClose}
      />
      <div className={styles.body}>
        <div className={styles.fields}>
          <div>
            <Label className={styles.label}>Model</Label>
            <ModelSelector
              selectedModelId={selectedModelId}
              onModelChange={setSelectedModelId}
              machineId={machineId}
              // Persona, the mode row and the message below always leave this much room above the footer
              dropdownMaxHeight="var(--space-72)"
              dropdownPosition="auto"
              compact={false}
              variant="field"
            />
          </div>

          <div>
            <Label className={styles.label}>Persona</Label>
            <Select
              value={personaName}
              onChange={(e) => setPersonaName(e.target.value)}
              className={styles['persona-select']}
            >
              <option value={DEFAULT_PERSONA}>Default</option>
              {personas.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>

          <div className={styles['field-row']}>
            {selectedThinkingOption && (
              <div>
                <Label className={styles.label}>Thinking</Label>
                <Dropdown
                  value={selectedThinkingOption}
                  items={thinkingModes}
                  getItemKey={(m) => m.value ?? 'off'}
                  getItemLabel={(m) => m.label}
                  onSelect={setThinkingMode}
                  leftIcon={Brain}
                  triggerVariant="field"
                  width="100%"
                  dropdownPosition="bottom"
                  ariaLabel="Thinking"
                />
              </div>
            )}
            <div>
              <Label className={styles.label}>Permissions</Label>
              <Dropdown
                value={selectedPermissionOption}
                items={permissionModes}
                getItemKey={(m) => m.value}
                getItemLabel={(m) => m.label}
                onSelect={(m) => setPermissionMode(m.value)}
                leftIcon={Shield}
                triggerVariant="field"
                width="100%"
                dropdownPosition="bottom"
                ariaLabel="Permissions"
              />
            </div>
          </div>

          <div>
            <Label className={styles.label}>Initial message</Label>
            <div className={styles['message-input-wrap']}>
              {hasSuggestions && (
                <SlashCommandsPanel
                  suggestions={filteredCommands}
                  highlightedIndex={highlightedIndex}
                  onSelect={selectCommand}
                />
              )}
              <Textarea
                ref={textareaRef}
                value={message}
                onChange={(e) => {
                  setMessage(e.target.value);
                  setCursorPosition(e.target.selectionStart);
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  handleSlashKeyDown(e);
                }}
                onKeyUp={handleCursorChange}
                onClick={handleCursorChange}
                onSelect={handleCursorChange}
                placeholder="Message Agentrove... (/ for commands)"
                rows={3}
                className={styles['message-textarea']}
              />
            </div>
          </div>
        </div>
      </div>

      <DialogFooter
        onCancel={onClose}
        onSave={handleCreate}
        saveLabel="Create"
        saving={createSubThread.isPending}
      />
    </BaseModal>
  );
}
