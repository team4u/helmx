/**
 * Compact `28px` (`sm` tier) Vault Switcher rendered at the top of `NotesSidebar`
 * (and automatically inside the split-pane `Folders` Popover).
 *
 * Uses `@helmx/ui` `<Popover>`, `<PopoverHeader>`, `<PopoverItem>`, and `<HelmxIcon>`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useState, type ReactNode } from 'react'
import {
  HelmxIcon,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverTrigger,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { NotesVaultInfo } from './models.ts'
import { NOTES_COPY } from './copy.ts'

export interface VaultSwitcherProps {
  vaults: readonly NotesVaultInfo[]
  activeVaultId: string
  onSelectVault: (vaultId: string) => void
  onOpenLinkFolder: () => void
  onOpenManageVaults: () => void
}

export function VaultSwitcher({
  vaults,
  activeVaultId,
  onSelectVault,
  onOpenLinkFolder,
  onOpenManageVaults,
}: VaultSwitcherProps): ReactNode {
  const t = usePluginTranslator()
  const [open, setOpen] = useState(false)

  const activeVault =
    vaults.find((v) => v.id === activeVaultId) ??
    vaults.find((v) => v.isDefault) ??
    vaults[0]
  const activeLabel =
    activeVault === undefined || activeVault.isDefault
      ? t(NOTES_COPY.defaultVaultLabel)
      : activeVault.label

  return (
    <div className="notes-vault-switcher">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="notes-vault-switcher-trigger"
            aria-label={t(NOTES_COPY.vaultSwitcherLabel)}
            title={activeVault?.path ? `${activeLabel} (${activeVault.path})` : activeLabel}
          >
            <HelmxIcon
              name={activeVault?.isDefault !== false ? 'book-open' : 'folder'}
              size={13}
            />
            <span className="notes-vault-switcher-label">{activeLabel}</span>
            <HelmxIcon
              name="chevrons-up-down"
              size={12}
              className="notes-vault-switcher-chevron"
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={4}
          className="notes-vault-switcher-popover"
        >
          <PopoverHeader title={t(NOTES_COPY.vaultSwitcherHeading)} divider />
          <div className="notes-vault-switcher-list" role="menu">
            {vaults.map((vault) => {
              const displayLabel = vault.isDefault
                ? t(NOTES_COPY.defaultVaultLabel)
                : vault.label
              const selected = vault.id === activeVaultId
              return (
                <PopoverItem
                  key={vault.id}
                  active={selected}
                  selected={selected}
                  icon={vault.isDefault ? 'book-open' : 'folder'}
                  meta={vault.path || undefined}
                  trailing={
                    !vault.exists ? (
                      <HelmxIcon
                        name="alert-triangle"
                        size={12}
                        className="notes-vault-missing-icon"
                      />
                    ) : undefined
                  }
                  onClick={() => {
                    setOpen(false)
                    onSelectVault(vault.id)
                  }}
                >
                  {displayLabel}
                </PopoverItem>
              )
            })}
          </div>
          <div className="notes-vault-switcher-footer">
            <PopoverItem
              icon="plus"
              onClick={() => {
                setOpen(false)
                onOpenLinkFolder()
              }}
            >
              {t(NOTES_COPY.linkLocalFolder)}
            </PopoverItem>
            <PopoverItem
              icon="settings"
              onClick={() => {
                setOpen(false)
                onOpenManageVaults()
              }}
            >
              {t(NOTES_COPY.manageVaults)}
            </PopoverItem>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
