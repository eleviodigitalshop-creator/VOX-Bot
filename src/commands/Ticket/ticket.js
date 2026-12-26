import { getColor } from '../../config/bot.js';
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    MessageFlags,
} from 'discord.js';
import { createEmbed, successEmbed } from '../../utils/embeds.js';
import { getGuildConfig, setGuildConfig } from '../../services/config/guildConfig.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { handleInteractionError, replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import ticketsConfig from '../../config/tickets.config.js';

import ticketConfig from './modules/ticket_dashboard.js';

export default {
    data: new SlashCommandBuilder()
        .setName('ticket')
        .setDescription("Manages the server's ticket system.")
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addSubcommand((subcommand) =>
            subcommand
                .setName('setup')
                .setDescription('Sets up the ticket creation panel in a specified channel.')
                .addChannelOption((option) =>
                    option
                        .setName('panel_channel')
                        .setDescription('The channel where the ticket panel will be sent.')
                        .addChannelTypes(ChannelType.GuildText)
                        .setRequired(true),
                )
                .addStringOption((option) =>
                    option
                        .setName('panel_message')
                        .setDescription('The main message/description for the ticket panel.')
                        .setRequired(true),
                )
                .addStringOption((option) =>
                    option
                        .setName('button_label')
                        .setDescription('The label for the ticket creation button (default: Create Ticket)')
                        .setRequired(false),
                )
                .addChannelOption((option) =>
                    option
                        .setName('category')
                        .setDescription('The default category where new tickets will be created (optional).')
                        .addChannelTypes(ChannelType.GuildCategory)
                        .setRequired(false),
                )
                .addChannelOption((option) =>
                    option
                        .setName('closed_category')
                        .setDescription('The category where closed tickets will be moved (optional).')
                        .addChannelTypes(ChannelType.GuildCategory)
                        .setRequired(false),
                )
                .addRoleOption((option) =>
                    option
                        .setName('staff_role')
                        .setDescription('The default role that can access tickets (optional).')
                        .setRequired(false),
                )
                .addChannelOption((option) =>
                    option
                        .setName('setup_log_channel')
                        .setDescription('Optional channel for setup/config logs (kept separate from transcript logs).')
                        .addChannelTypes(ChannelType.GuildText)
                        .setRequired(false),
                )
                .addChannelOption((option) =>
                    option
                        .setName('staff_report_log_channel')
                        .setDescription('Private log channel for report_staff transcripts (Admin/Owner only).')
                        .addChannelTypes(ChannelType.GuildText)
                        .setRequired(false),
                )
                .addIntegerOption((option) =>
                    option
                        .setName('max_tickets_per_user')
                        .setDescription('Maximum number of tickets a user can create (default: 3)')
                        .setMinValue(1)
                        .setMaxValue(10)
                        .setRequired(false),
                )
                .addBooleanOption((option) =>
                    option
                        .setName('dm_on_close')
                        .setDescription('Send DM to user when their ticket is closed (default: true)')
                        .setRequired(false),
                )
                .addBooleanOption((option) =>
                    option
                        .setName('multi_category_menu')
                        .setDescription('Show select menu for report_staff, report_member, partnerships, questions (default: true)')
                        .setRequired(false),
                ),
        )
        .addSubcommand((subcommand) =>
            subcommand
                .setName('dashboard')
                .setDescription('Open the interactive ticket system dashboard'),
        ),
    category: 'ticket',

    async execute(interaction, config, client) {
        const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferred) {
            return;
        }

        if (!interaction.member?.permissions?.has(PermissionFlagsBits.ManageChannels)) {
            logger.warn('Ticket command permission denied', {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'ticket',
            });
            return await replyUserError(interaction, {
                type: ErrorTypes.PERMISSION,
                message: 'You need the `Manage Channels` permission for this action.',
            });
        }

        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'dashboard') {
            return ticketConfig.execute(interaction, config, client);
        }

        if (subcommand === 'setup') {
            const existingConfig = (await getGuildConfig(client, interaction.guildId)) || {};
            if (existingConfig?.ticketPanelChannelId) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.UNKNOWN,
                    message: `This server already has a ticket system set up (panel in <#${existingConfig.ticketPanelChannelId}>).\n\nOnly one ticket system is supported per server. Use \`/ticket dashboard\` to edit or update the existing setup, or select **Delete System** from the dashboard to remove it and start fresh.`,
                });
            }

            const panelChannel = interaction.options.getChannel('panel_channel');
            const categoryChannel = interaction.options.getChannel('category');
            const closedCategoryChannel = interaction.options.getChannel('closed_category');
            const staffRole = interaction.options.getRole('staff_role');
            const setupLogChannel = interaction.options.getChannel('setup_log_channel');
            const staffReportLogChannel = interaction.options.getChannel('staff_report_log_channel');
            const panelMessage =
                interaction.options.getString('panel_message') ||
                'Click the button below to create a support ticket.';
            const buttonLabel = interaction.options.getString('button_label') || 'Create Ticket';
            const maxTicketsPerUser = interaction.options.getInteger('max_tickets_per_user') ?? 3;
            const dmOnClose = interaction.options.getBoolean('dm_on_close') !== false;
            const multiCategoryMenu = interaction.options.getBoolean('multi_category_menu') !== false;

            const setupEmbed = createEmbed({
                title: 'Support Tickets',
                description: panelMessage,
                color: getColor('info'),
            });

            const components = [];

            if (multiCategoryMenu) {
                const categorySelect = new StringSelectMenuBuilder()
                    .setCustomId('ticket:open_select')
                    .setPlaceholder('Alege categoria tichetului...')
                    .addOptions(
                        {
                            label: 'Report Staff',
                            description: 'Raportare confidențială (vizibilă doar Admin/Owner).',
                            value: 'report_staff',
                            emoji: '🛡️',
                        },
                        {
                            label: 'Report Member',
                            description: 'Raportează un membru din server.',
                            value: 'report_member',
                            emoji: '🚨',
                        },
                        {
                            label: 'Partnerships',
                            description: 'Propuneri de parteneriat și colaborări.',
                            value: 'partnerships',
                            emoji: '🤝',
                        },
                        {
                            label: 'Întrebări',
                            description: 'Întrebări generale sau ajutor.',
                            value: 'questions',
                            emoji: '❓',
                        },
                    );
                components.push(new ActionRowBuilder().addComponents(categorySelect));
            }

            const ticketButton = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('create_ticket')
                    .setLabel(buttonLabel)
                    .setStyle(ButtonStyle.Primary)
                    .setEmoji('📩'),
            );
            components.push(ticketButton);

            try {
                const sentPanel = await panelChannel.send({
                    embeds: [setupEmbed],
                    components,
                });

                const resolvedStaffReportLogId =
                    staffReportLogChannel?.id ||
                    ticketsConfig?.categories?.report_staff?.logChannelId ||
                    process.env.ADMIN_TICKETS_LOG_CHANNEL_ID ||
                    null;

                if (client.db && interaction.guildId) {
                    const currentConfig = {
                        ...existingConfig,
                        ticketCategoryId: categoryChannel ? categoryChannel.id : null,
                        ticketClosedCategoryId: closedCategoryChannel ? closedCategoryChannel.id : null,
                        ticketStaffRoleId: staffRole ? staffRole.id : null,
                        ticketPanelChannelId: panelChannel.id,
                        ticketPanelMessageId: sentPanel?.id || null,
                        ticketPanelMessage: panelMessage,
                        ticketButtonLabel: buttonLabel,
                        maxTicketsPerUser,
                        dmOnClose,
                        multiCategoryMenu,
                        setupLogChannelId: setupLogChannel ? setupLogChannel.id : null,
                        staffReportLogChannelId: resolvedStaffReportLogId,
                    };

                    await setGuildConfig(client, interaction.guildId, currentConfig);
                    logger.info('Ticket configuration saved', {
                        guildId: interaction.guildId,
                        categoryId: categoryChannel?.id,
                        closedCategoryId: closedCategoryChannel?.id,
                        staffRoleId: staffRole?.id,
                        setupLogChannelId: setupLogChannel?.id,
                        staffReportLogChannelId: resolvedStaffReportLogId,
                        maxTickets: maxTicketsPerUser,
                        dmOnClose,
                    });
                } else {
                    logger.error('Ticket setup: database unavailable, panel sent but configuration was NOT saved', {
                        guildId: interaction.guildId,
                    });
                }

                let successMessage = `The ticket creation panel has been sent to ${panelChannel}.`;

                if (categoryChannel) {
                    successMessage += ` New tickets will be created in the **${categoryChannel.name}** category.`;
                } else {
                    successMessage += ' New tickets will be created in a new "Tickets" category.';
                }

                if (closedCategoryChannel) {
                    successMessage += ` Closed tickets will be moved to **${closedCategoryChannel.name}**.`;
                }

                if (staffRole) {
                    successMessage += ` **${staffRole.name}** role will have access to tickets.`;
                }

                successMessage += `\n\n**Max Tickets Per User:** ${maxTicketsPerUser}\n**DM on Close:** ${dmOnClose ? 'Enabled' : 'Disabled'}\n**Categories Menu:** ${multiCategoryMenu ? 'Enabled' : 'Disabled'}`;
                if (resolvedStaffReportLogId) {
                    successMessage += `\n**Staff Report Logs:** <#${resolvedStaffReportLogId}>`;
                }

                await InteractionHelper.safeEditReply(interaction, {
                    embeds: [successEmbed('Ticket Panel Set Up', successMessage)],
                });

                logger.info('Ticket panel setup completed', {
                    userId: interaction.user.id,
                    userTag: interaction.user.tag,
                    guildId: interaction.guildId,
                    panelChannelId: panelChannel.id,
                    categoryId: categoryChannel?.id,
                    closedCategoryId: closedCategoryChannel?.id,
                    staffRoleId: staffRole?.id,
                    maxTickets: maxTicketsPerUser,
                    dmOnClose,
                    commandName: 'ticket_setup',
                });

                if (setupLogChannel) {
                    const logEmbed = createEmbed({
                        title: 'Ticket System Setup (Configuration Log)',
                        description: `The ticket panel was set up in ${panelChannel} by ${interaction.user}.`,
                        color: getColor('warning'),
                    }).addFields(
                        { name: 'Panel Channel', value: panelChannel.toString(), inline: true },
                        {
                            name: 'Ticket Category',
                            value: categoryChannel ? categoryChannel.toString() : 'None specified.',
                            inline: true,
                        },
                        {
                            name: 'Closed Category',
                            value: closedCategoryChannel ? closedCategoryChannel.toString() : 'None specified.',
                            inline: true,
                        },
                        {
                            name: 'Staff Role',
                            value: staffRole ? staffRole.toString() : 'None specified.',
                            inline: true,
                        },
                        {
                            name: 'Staff Report Log',
                            value: resolvedStaffReportLogId ? `<#${resolvedStaffReportLogId}>` : 'Not configured (isolated).',
                            inline: true,
                        },
                        { name: 'Max Tickets Per User', value: maxTicketsPerUser.toString(), inline: true },
                        { name: 'DM on Close', value: dmOnClose ? 'Enabled' : 'Disabled', inline: true },
                        { name: 'Moderator', value: `${interaction.user.tag} (${interaction.user.id})`, inline: false },
                    );

                    await setupLogChannel.send({ embeds: [logEmbed] }).catch((err) => {
                        logger.warn('Failed to send ticket setup log embed', {
                            error: err.message,
                            setupLogChannelId: setupLogChannel.id,
                        });
                    });
                }
            } catch (error) {
                logger.error('Ticket setup error', {
                    error: error.message,
                    stack: error.stack,
                    userId: interaction.user.id,
                    guildId: interaction.guildId,
                    commandName: 'ticket_setup',
                });
                if (interaction.deferred || interaction.replied) {
                    await replyUserError(interaction, {
                        type: ErrorTypes.UNKNOWN,
                        message:
                            "Could not send the ticket panel or save configuration. Check the bot's permissions (especially the ability to send messages in the target channel) and database connection.",
                    }).catch((err) => {
                        logger.error('Failed to send error reply', {
                            error: err.message,
                            guildId: interaction.guildId,
                        });
                    });
                } else {
                    await handleInteractionError(interaction, error, {
                        commandName: 'ticket_setup',
                        source: 'ticket_setup_command',
                    });
                }
            }
        }
    },
};
