import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000; // 28 days (Discord limit)

function parseDuration(input) {
    if (!input || typeof input !== 'string') return null;

    const trimmed = input.trim().toLowerCase();
    const match = trimmed.match(/^(\d+)\s*(s|sec|m|min|h|hr|d|w)$/);
    if (!match) return null;

    const value = Number(match[1]);
    const unit = match[2];

    if (!Number.isFinite(value) || value <= 0) return null;

    const multipliers = {
        s: 1000,
        sec: 1000,
        m: 60 * 1000,
        min: 60 * 1000,
        h: 60 * 60 * 1000,
        hr: 60 * 60 * 1000,
        d: 24 * 60 * 60 * 1000,
        w: 7 * 24 * 60 * 60 * 1000,
    };

    return value * multipliers[unit];
}

export default {
    data: new SlashCommandBuilder()
        .setName('mute')
        .setDescription('Timeout (mute) a user for a specified duration.')
        .addUserOption((option) =>
            option
                .setName('target')
                .setDescription('User to mute')
                .setRequired(true),
        )
        .addStringOption((option) =>
            option
                .setName('time')
                .setDescription('Duration (e.g. 10m, 2h, 1d, up to 28d)')
                .setRequired(true),
        )
        .addStringOption((option) =>
            option.setName('reason').setDescription('Reason for muting the user'),
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
    category: 'moderation',

    async execute(interaction, _config, client) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction);
        if (!deferSuccess) {
            logger.warn('Mute interaction defer failed', {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'mute',
            });
            return;
        }

        const targetUser = interaction.options.getUser('target');
        const member = interaction.options.getMember('target');
        const timeInput = interaction.options.getString('time');
        const reason = interaction.options.getString('reason') || 'No reason provided';

        if (!targetUser) {
            throw new TitanBotError(
                'Missing target user',
                ErrorTypes.USER_INPUT,
                'You must specify a user to mute.',
                { subtype: 'invalid_user' },
            );
        }

        if (targetUser.id === interaction.user.id) {
            throw new TitanBotError(
                'Cannot mute self',
                ErrorTypes.VALIDATION,
                'You cannot mute yourself.',
            );
        }

        if (targetUser.id === client.user.id) {
            throw new TitanBotError(
                'Cannot mute bot',
                ErrorTypes.VALIDATION,
                'You cannot mute the bot.',
            );
        }

        if (!member) {
            throw new TitanBotError(
                'Target not found',
                ErrorTypes.USER_INPUT,
                'The target user is not currently in this server.',
            );
        }

        const durationMs = parseDuration(timeInput);
        if (!durationMs) {
            throw new TitanBotError(
                'Invalid duration',
                ErrorTypes.USER_INPUT,
                'Invalid duration format. Use something like `10m`, `2h`, `1d`, or `1w`.',
            );
        }

        if (durationMs > MAX_TIMEOUT_MS) {
            throw new TitanBotError(
                'Duration too long',
                ErrorTypes.VALIDATION,
                'Discord timeouts cannot exceed 28 days.',
            );
        }

        if (!member.moderatable) {
            throw new TitanBotError(
                'Member not moderatable',
                ErrorTypes.PERMISSION,
                'I do not have permission to timeout this user (check role hierarchy).',
            );
        }

        const auditReason = `${reason} — by ${interaction.user.tag}`;
        await member.timeout(durationMs, auditReason);

        await InteractionHelper.safeEditReply(interaction, {
            embeds: [
                successEmbed(
                    `🔇 **Muted** ${targetUser.tag}.`,
                    `**Duration:** ${timeInput}\n**Reason:** ${reason}`,
                ),
            ],
        });
    },
};
