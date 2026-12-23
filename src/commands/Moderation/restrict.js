import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { getRestrictCaseLabel } from '../../utils/caseCounter.js';

const actionChoices = [
    { name: 'Add', value: 'add' },
    { name: 'Remove', value: 'remove' },
];

export default {
    data: new SlashCommandBuilder()
        .setName('restrict')
        .setDescription('Toggle, add, or remove the Restricted role on a user.')
        .addUserOption((option) =>
            option
                .setName('target')
                .setDescription('User to restrict or unrestrict')
                .setRequired(true),
        )
        .addStringOption((option) =>
            option
                .setName('action')
                .setDescription('Optional: force Add or Remove (otherwise toggles automatically)')
                .setRequired(false)
                .addChoices(...actionChoices),
        )
        .addStringOption((option) =>
            option.setName('reason').setDescription('Reason for restricting the user'),
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
    category: 'moderation',

    async execute(interaction, config, client) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction);
        if (!deferSuccess) {
            logger.warn('Restrict interaction defer failed', {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'restrict',
            });
            return;
        }

        const targetUser = interaction.options.getUser('target');
        const member = interaction.options.getMember('target');
        const requestedAction = interaction.options.getString('action');
        const reason = interaction.options.getString('reason') || 'No reason provided';

        if (!targetUser) {
            throw new TitanBotError(
                'Missing target user',
                ErrorTypes.USER_INPUT,
                'You must specify a user to restrict.',
                { subtype: 'invalid_user' },
            );
        }

        if (targetUser.id === interaction.user.id) {
            throw new TitanBotError(
                'Cannot restrict self',
                ErrorTypes.VALIDATION,
                'You cannot restrict yourself.',
            );
        }

        if (targetUser.id === client.user.id) {
            throw new TitanBotError(
                'Cannot restrict bot',
                ErrorTypes.VALIDATION,
                'You cannot restrict the bot.',
            );
        }

        if (!member) {
            throw new TitanBotError(
                'Target not found',
                ErrorTypes.USER_INPUT,
                'The target user is not currently in this server.',
            );
        }

        const roleId =
            process.env.RESTRICTED_ROLE_ID ||
            config?.moderation?.restrictedRoleId;

        if (!roleId) {
            throw new TitanBotError(
                'Missing restricted role ID',
                ErrorTypes.CONFIGURATION,
                'Restricted role ID is not configured (set RESTRICTED_ROLE_ID).',
            );
        }

        const role = interaction.guild.roles.cache.get(roleId);
        if (!role) {
            throw new TitanBotError(
                'Restricted role not found',
                ErrorTypes.CONFIGURATION,
                'The Restricted role does not exist on this server.',
            );
        }

        const hasRole = member.roles.cache.has(role.id);
        const action = requestedAction || (hasRole ? 'remove' : 'add');

        let caseLabel = 'Restrict - #N/A';
        try {
            caseLabel = await getRestrictCaseLabel(
                interaction.guildId,
                targetUser.id,
                action,
                'Restrict',
            );
        } catch (err) {
            logger.warn('Failed to generate case label', { error: err?.message });
        }

        const auditReason = `[${caseLabel}] ${reason} — by ${interaction.user.tag}`;
        if (action === 'add') {
            await member.roles.add(role, auditReason);
        } else {
            await member.roles.remove(role, auditReason);
        }

        const actionLabel = action === 'add' ? '🔒 **Restricted**' : '🔓 **Unrestricted**';

        await InteractionHelper.safeEditReply(interaction, {
            embeds: [
                successEmbed(
                    `${actionLabel} ${targetUser.tag}.`,
                    `**Reason:** ${reason}\n**Case ID:** ${caseLabel}`,
                ),
            ],
        });
    },
};
