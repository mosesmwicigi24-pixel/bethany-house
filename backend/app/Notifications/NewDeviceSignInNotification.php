<?php

namespace App\Notifications;

use Illuminate\Notifications\Notification;

class NewDeviceSignInNotification extends Notification
{
    public function __construct(private readonly array $details) {}

    public function via(object $notifiable): array
    {
        return ['database'];
    }

    public function toDatabase(object $notifiable): array
    {
        return [
            'title' => 'Sign-in from an unassociated device',
            // Old notifications may outlive an administrator's role. Keep
            // account/device data behind the live super-admin detail check.
            'body' => $this->details['event_id'] ? 'A staff account signed in on an unassociated device. View details.' : 'A staff account signed in on an unassociated device. Details unavailable.',
            'action_url' => $this->details['event_id'] ? '/notifications?device_sign_in_event=' . $this->details['event_id'] : '/notifications',
            'icon' => 'shield',
            'data' => [
                'event' => 'unassociated_device_sign_in', 'event_id' => $this->details['event_id'],
            ],
        ];
    }

    public function toArray(object $notifiable): array
    {
        return [
            'title' => 'Sign-in from an unassociated device',
            // Reverb and web push can appear on shared/locked screens.
            'body' => 'A staff account signed in on an unassociated device. Open notifications for details.',
            'action_url' => '/notifications',
            'icon' => 'shield',
            'data' => [
                'event' => 'unassociated_device_sign_in',
            ],
        ];
    }
}
