/**
 * Compact `28px` (`sm` tier) Vault Switcher rendered at the top of `NotesSidebar`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useState, type ReactNode } from 'react'
import { Badge, HelmxIcon, Popover, PopoverContent, PopoverHeader, PopoverItem, PopoverTrigger } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { formatVaultMetaPath, type NotesVaultInfo } from './models.ts'
import { NOTES_COPY } from './copy.ts'

export interface VaultSwitcherProps {
  vaults: readonly NotesVaultInfo[]
  activeVaultId: string
  onSelectVault: (vaultId: string) => void
  onOpenLinkFolder: () => void
  onOpenManageVaults: () => void
}

const vaultIcon = (vault?: NotesVaultInfo): 'server' | 'book-open' | 'folder' =>
  vault?.nodeId !== undefined && vault.nodeId !== 'local' ? 'server' : vault?.isDefault !== false ? 'book-open' : 'folder'

export function VaultSwitcher({
  vaults, activeVaultId, onSelectVault, onOpenLinkFolder, onOpenManageVaults,
}: VaultSwitcherProps): ReactNode {
  const t = usePluginTranslator()
  const [open, setOpen] = useState(false)

  const activeVault = vaults.find((v) => v.id === activeVaultId) ?? vaults.find((v) => v.isDefault) ?? vaults[0]
  const activeLabel = activeVault === undefined || activeVault.isDefault ? t(NOTES_COPY.defaultVaultLabel) : activeVault.label
  const activeMetaPath = activeVault !== undefined ? formatVaultMetaPath(activeVault) : undefined

  return (
    <div className="notes-vault-switcher min-w-0">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button" className="notes-vault-switcher-trigger flex-row w-full min-w-0"
            aria-label={t(NOTES_COPY.vaultSwitcherLabel)}
            title={activeMetaPath ? `${activeLabel} (${activeMetaPath})` : activeLabel}
          >
            <HelmxIcon name={vaultIcon(activeVault)} size={13} />
            <span className="notes-vault-switcher-label flex-1 truncate">{activeLabel}</span>
            {activeVault?.online === false ? <Badge tone="warn">{t(NOTES_COPY.vaultBadgeOffline)}</Badge> : null}
            <HelmxIcon name="chevrons-up-down" size={12} className="notes-vault-switcher-chevron shrink-0 text-muted" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={4} className="notes-vault-switcher-popover flex-col gap-1">
          <PopoverHeader title={t(NOTES_COPY.vaultSwitcherHeading)} divider />
          <div className="notes-vault-switcher-list flex-col" role="menu">
            {vaults.map((vault) => {
              const selected = vault.id === activeVaultId
              return (
                <PopoverItem
                  key={vault.id} active={selected} selected={selected} icon={vaultIcon(vault)}
                  meta={formatVaultMetaPath(vault)}
                  trailing={
                    vault.online === false ? <Badge tone="warn">{t(NOTES_COPY.vaultBadgeOffline)}</Badge>
                      : !vault.exists ? <HelmxIcon name="alert-triangle" size={12} className="notes-vault-missing-icon" />
                      : undefined
                  }
                  onClick={() => { setOpen(false); onSelectVault(vault.id) }}
                >
                  {vault.isDefault ? t(NOTES_COPY.defaultVaultLabel) : vault.label}
                </PopoverItem>
              )
            })}
          </div>
          <div className="notes-vault-switcher-footer flex-col divider-t">
            <PopoverItem icon="plus" onClick={() => { setOpen(false); onOpenLinkFolder() }}>{t(NOTES_COPY.linkLocalFolder)}</PopoverItem>
            <PopoverItem icon="settings" onClick={() => { setOpen(false); onOpenManageVaults() }}>{t(NOTES_COPY.manageVaults)}</PopoverItem>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
