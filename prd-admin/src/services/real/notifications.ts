import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';
import type {
  GetAdminNotificationsContract,
  ClaimNotificationToastContract,
  HandleBatchAdminNotificationsContract,
  NotificationBatchResult,
  HandleAdminNotificationContract,
  HandleAllAdminNotificationsContract,
  GetAdminNotificationsResponse,
  AdminPushDeliveryLog,
  AdminPushProfile,
  AdminPushSubscription,
  GetAdminPushSubscriptionsContract,
  GetAdminPushSubscriptionsResponse,
  TestAdminPushSubscriptionContract,
  UpdateAdminPushProfileContract,
  UpdateAdminPushSubscriptionContract,
} from '@/services/contracts/notifications';

export const getAdminNotificationsReal: GetAdminNotificationsContract = async (args) => {
  const includeHandled = Boolean(args?.includeHandled);
  const qs = includeHandled ? '?includeHandled=true' : '';
  return await apiRequest<GetAdminNotificationsResponse>(`${api.dashboard.notifications.list()}${qs}`, { method: 'GET' });
};

export const claimNotificationToastReal: ClaimNotificationToastContract = (args) =>
  apiRequest<{ granted: boolean }>(api.dashboard.notifications.claimToast(), { method: 'POST', body: args });

export const handleAdminNotificationReal: HandleAdminNotificationContract = async (id) => {
  const nid = encodeURIComponent(String(id || '').trim());
  return await apiRequest<{ handled: boolean }>(api.dashboard.notifications.handle(nid), { method: 'POST', body: {} });
};

export const handleAllAdminNotificationsReal: HandleAllAdminNotificationsContract = async () => {
  return await apiRequest<{ handled: boolean }>(api.dashboard.notifications.handleAll(), { method: 'POST', body: {} });
};

export const getAdminPushSubscriptionsReal: GetAdminPushSubscriptionsContract = async () => {
  return await apiRequest<GetAdminPushSubscriptionsResponse>(api.dashboard.notifications.subscriptions(), { method: 'GET' });
};

export const updateAdminPushSubscriptionReal: UpdateAdminPushSubscriptionContract = async (topicKey, request) => {
  return await apiRequest<{ subscription: AdminPushSubscription }>(api.dashboard.notifications.subscription(topicKey), { method: 'PUT', body: request });
};

export const updateAdminPushProfileReal: UpdateAdminPushProfileContract = async (request) => {
  return await apiRequest<{ defaultProfile: AdminPushProfile }>(api.dashboard.notifications.subscriptionDefaultProfile(), { method: 'PUT', body: request });
};

export const testAdminPushSubscriptionReal: TestAdminPushSubscriptionContract = async (topicKey, request) => {
  return await apiRequest<{ delivery: AdminPushDeliveryLog }>(api.dashboard.notifications.testSubscription(topicKey), { method: 'POST', body: request });
};

export const handleBatchAdminNotificationsReal: HandleBatchAdminNotificationsContract = async (request) => apiRequest<NotificationBatchResult>(api.dashboard.notifications.handleBatch(), { method: 'POST', body: request });
