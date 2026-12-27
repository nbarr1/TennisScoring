import { useEffect } from 'react';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { useRouter } from 'expo-router';
import { registerFcmToken } from '@tennis/firebase-client';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

export function useNotifications(userId: string | null | undefined) {
  const router = useRouter();

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;

    const handleNotificationResponse = (response: Notifications.NotificationResponse) => {
      const data = response.notification.request.content.data as {
        type?: string;
        matchId?: string;
        channelId?: string;
      };
      const goToMatch =
        typeof data.matchId === 'string' &&
        data.matchId.length > 0 && (
          data.type === 'report_submitted' ||
          data.type === 'report_disputed' ||
          data.type === 'report_auto_confirmed' ||
          data.type === 'appeal_requested' ||
          data.type === 'appeal_decided' ||
          data.type === 'match_accepted' ||
          data.type === 'match_proposed' ||
          data.type === 'match_reminder' ||
          data.type === 'playoff_match_ready' ||
          data.type === 'playoff_completed'
        );
      if (goToMatch) {
        router.push({ pathname: '/match/[id]', params: { id: data.matchId! } } as never);
      } else if (data.type === 'match_proposal_cancelled' || data.type === 'match_started') {
        router.push('/(tabs)/matches' as never);
      } else if (data.type === 'message' && typeof data.channelId === 'string' && data.channelId.length > 0) {
        router.push({ pathname: '/conversation/[channelId]', params: { channelId: data.channelId } } as never);
      } else if (data.type === 'message') {
        router.push('/(tabs)/messages' as never);
      }
    };

    async function setup() {
      const { status: existing } = await Notifications.getPermissionsAsync();
      let status = existing;
      if (existing !== 'granted') {
        const { status: requested } = await Notifications.requestPermissionsAsync();
        status = requested;
      }
      if (cancelled || status !== 'granted') return;

      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('default', {
          name: 'Tennis League',
          importance: Notifications.AndroidImportance.HIGH,
          vibrationPattern: [0, 250, 250, 250],
          lightColor: '#1a472a',
        });
        const token = await Notifications.getDevicePushTokenAsync();
        if (!cancelled && typeof token.data === 'string' && token.data.length > 0) {
          await registerFcmToken(userId!, token.data);
        }
      }
      // Note: On iOS, getDevicePushTokenAsync() returns a raw APNs hex token
      // rather than an FCM registration token, which firebase-admin/messaging
      // cannot deliver to directly. Register only once an FCM token bridge is wired.
    }

    setup().catch((err) => {
      console.warn('Push notification setup failed:', err);
    });

    // Handle a notification tap that launched the app from a killed state.
    Notifications.getLastNotificationResponseAsync()
      .then((response) => {
        if (!cancelled && response) handleNotificationResponse(response);
      })
      .catch((err) => {
        console.warn('Could not read last notification response:', err);
      });

    const tapSub = Notifications.addNotificationResponseReceivedListener(handleNotificationResponse);

    return () => {
      cancelled = true;
      tapSub.remove();
    };
    // expo-router's router is stable; listeners are re-registered per account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);
}
