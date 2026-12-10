import { useCallback, useRef, useState } from 'react';
import { KeyRound, Ban, RotateCcw, ShieldCheck, AlertTriangle } from 'lucide-react';
import adminApi from '../api/adminApi';
import { useRemote } from '../lib/useRemote';
import { PageHeader } from '../components/ui/PageHeader';
import { Card } from '../components/ui/Card';
import { Select } from '../components/ui/Select';
import { Input } from '../components/ui/Input';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { StatusBadge } from '../components/ui/StatusBadge';
import { Table, THead, Th, TBody, Td } from '../components/ui/Table';
import { IconButton } from '../components/ui/IconButton';
import { EmptyState, ErrorState, TableSkeleton } from '../components/ui/States';
import { useConfirm } from '../components/ui/confirmContext';
import { useToast } from '../components/ui/toastContext';

/**
 * The master account's view of every admin login: level, last sign-in, and
 * whether it can still sign in. Passwords are stored one-way, so they can be
 * reset here but never shown. The server refuses all of this to anyone but the
 * master (routes/admin.js, masterOnly).
 */

const LEVELS = [
    { value: 'super_admin', label: 'Super admin', help: 'Everything, including overriding settlement limits.' },
    { value: 'admin', label: 'Admin', help: 'Everything except settlement overrides.' },
    { value: 'moderator', label: 'Moderator', help: 'Reviews venues, events and brands. No money, users, ID checks, audit trail or deleting.' },
];
const MIN_PASSWORD_LENGTH = 8;

const formatWhen = (value) => {
    if (!value) return 'Not since this page was added';
    const d = new Date(value);
    return Number.isNaN(d.getTime())
        ? '—'
        : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
};

function ResetPasswordDialog({ admin, onClose, onDone }) {
    const [password, setPassword] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const inputRef = useRef(null);
    const tooShort = password.length < MIN_PASSWORD_LENGTH;

    const submit = async (e) => {
        e.preventDefault();
        if (tooShort) return;
        setSaving(true);
        setError('');
        try {
            await adminApi.resetAdminPassword(admin._id, password);
            onDone(admin);
        } catch (err) {
            setError(err?.message || 'Could not reset the password');
            setSaving(false);
        }
    };

    return (
        <Modal
            open
            onClose={onClose}
            dismissible={!saving}
            initialFocusRef={inputRef}
            title={`New password for ${admin.name || admin.email}`}
            description="They are signed out everywhere and must use this password next time. Share it with them yourself."
        >
            <form onSubmit={submit} className="space-y-4">
                <Input
                    ref={inputRef}
                    label="New password"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    helperText={`At least ${MIN_PASSWORD_LENGTH} characters.`}
                    error={error || undefined}
                />
                <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
                    <Button type="submit" variant="danger" isLoading={saving} disabled={tooShort}>Set password</Button>
                </div>
            </form>
        </Modal>
    );
}

export default function AdminAccess() {
    const confirm = useConfirm();
    const toast = useToast();
    const [resetFor, setResetFor] = useState(null);
    const [busyId, setBusyId] = useState(null);

    const load = useCallback(() => adminApi.getAdmins(), []);
    const { data, loading, refreshing, error, reload } = useRemote(load);
    const admins = data?.admins || [];
    const defaultLevelCount = admins.filter((a) => a.levelIsDefault && a.isActive).length;

    const name = (a) => a.name || a.email;

    const changeLevel = async (admin, level) => {
        if (level === admin.adminRole && !admin.levelIsDefault) return;
        const label = LEVELS.find((l) => l.value === level)?.label || level;
        const ok = await confirm({
            title: `Make ${name(admin)} ${/^[aeiou]/i.test(label) ? 'an' : 'a'} ${label}?`,
            message: LEVELS.find((l) => l.value === level)?.help,
            confirmLabel: 'Change level',
        });
        if (!ok) return;
        setBusyId(admin._id);
        try {
            await adminApi.setAdminLevel(admin._id, level);
            toast.success(`${name(admin)} is now ${label}`);
            reload();
        } catch (err) {
            toast.error(err?.message || 'Could not change the level');
        } finally {
            setBusyId(null);
        }
    };

    const setActive = async (admin, active) => {
        const ok = await confirm(active
            ? { title: `Reactivate ${name(admin)}?`, message: 'They can sign in again with their current password.', confirmLabel: 'Reactivate' }
            : {
                title: `Deactivate ${name(admin)}?`,
                message: 'They are signed out everywhere now and cannot sign in until you reactivate them. Nothing else about the account changes.',
                confirmLabel: 'Deactivate',
                tone: 'danger',
            });
        if (!ok) return;
        setBusyId(admin._id);
        try {
            await adminApi.setAdminActive(admin._id, active);
            toast.success(`${name(admin)} is ${active ? 'reactivated' : 'deactivated'}`);
            reload();
        } catch (err) {
            toast.error(err?.message || 'Could not change access');
        } finally {
            setBusyId(null);
        }
    };

    return (
        <div className="p-4 sm:p-6 lg:p-8">
            <PageHeader
                title="Admin access"
                description="Everyone who can sign in to this admin app. Only the master account sees this page."
                count={loading ? null : admins.length}
            />

            <Card className="mb-4">
                <dl className="grid gap-3 text-sm sm:grid-cols-3">
                    {LEVELS.map((l) => (
                        <div key={l.value}>
                            <dt className="font-medium text-white">{l.label}</dt>
                            <dd className="mt-0.5 text-gray-400">{l.help}</dd>
                        </div>
                    ))}
                </dl>
            </Card>

            {defaultLevelCount > 0 && (
                <div role="status" className="mb-4 flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-3 text-sm text-amber-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>
                        {defaultLevelCount === 1 ? '1 active admin has' : `${defaultLevelCount} active admins have`} no level set, so they
                        get full Super admin access by default. Choose a level for each to limit what they can do.
                    </span>
                </div>
            )}

            <Card
                padded={false}
                aria-busy={loading || refreshing || undefined}
                className={`overflow-hidden transition-opacity ${refreshing ? 'opacity-60' : ''}`}
            >
                {error ? (
                    <ErrorState title="Couldn't load admin accounts" message={error} onRetry={reload} />
                ) : loading ? (
                    <TableSkeleton rows={4} columns={5} />
                ) : admins.length === 0 ? (
                    <EmptyState icon={ShieldCheck} title="No admin accounts" />
                ) : (
                    <Table label="Admin accounts">
                        <THead>
                            <Th>Account</Th>
                            <Th>Level</Th>
                            <Th>Last sign-in</Th>
                            <Th>Status</Th>
                            <Th className="text-right">Actions</Th>
                        </THead>
                        <TBody>
                            {admins.map((a) => {
                                const busy = busyId === a._id;
                                return (
                                    <tr key={a._id} className={a.isActive ? '' : 'opacity-70'}>
                                        <Td>
                                            <p className="font-medium text-white">{a.name || '—'}</p>
                                            <p className="text-xs text-gray-400">{a.email}</p>
                                        </Td>
                                        <Td>
                                            {a.isMasterAdmin ? (
                                                <StatusBadge tone="accent" icon={ShieldCheck}>Master</StatusBadge>
                                            ) : (
                                                <div className="w-40">
                                                    <Select
                                                        aria-label={`Level for ${name(a)}`}
                                                        value={a.levelIsDefault ? '' : a.adminRole}
                                                        disabled={busy}
                                                        onChange={(e) => changeLevel(a, e.target.value)}
                                                        options={[
                                                            ...(a.levelIsDefault ? [{ value: '', label: 'Not set (full)' }] : []),
                                                            ...LEVELS.map((l) => ({ value: l.value, label: l.label })),
                                                        ]}
                                                    />
                                                </div>
                                            )}
                                        </Td>
                                        <Td className="whitespace-nowrap text-gray-300">{formatWhen(a.lastLoginAt)}</Td>
                                        <Td>
                                            <StatusBadge value={a.isActive ? 'active' : 'blocked'}>{a.isActive ? 'Active' : 'Deactivated'}</StatusBadge>
                                        </Td>
                                        <Td className="text-right">
                                            {!a.isMasterAdmin && (
                                                <div className="flex justify-end gap-1">
                                                    <IconButton
                                                        icon={KeyRound}
                                                        label={`Reset password for ${name(a)}`}
                                                        onClick={() => setResetFor(a)}
                                                        disabled={busy}
                                                    />
                                                    {a.isActive ? (
                                                        <IconButton icon={Ban} tone="danger" label={`Deactivate ${name(a)}`} onClick={() => setActive(a, false)} disabled={busy} />
                                                    ) : (
                                                        <IconButton icon={RotateCcw} label={`Reactivate ${name(a)}`} onClick={() => setActive(a, true)} disabled={busy} />
                                                    )}
                                                </div>
                                            )}
                                        </Td>
                                    </tr>
                                );
                            })}
                        </TBody>
                    </Table>
                )}
            </Card>

            {resetFor && (
                <ResetPasswordDialog
                    admin={resetFor}
                    onClose={() => setResetFor(null)}
                    onDone={(a) => {
                        setResetFor(null);
                        toast.success(`New password set for ${name(a)}. They have been signed out.`);
                        reload();
                    }}
                />
            )}
        </div>
    );
}
