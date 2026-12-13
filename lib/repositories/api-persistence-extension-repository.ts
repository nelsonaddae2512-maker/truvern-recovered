import type { Prisma } from "@prisma/client";

export function persistApiUserFindUnique<T extends Prisma.UserFindUniqueArgs>(
  args: Prisma.SelectSubset<T, Prisma.UserFindUniqueArgs>,
  client: Pick<Prisma.TransactionClient, "user">,
) {
  return client.user.findUnique(args);
}

export function persistApiUserFindMany<T extends Prisma.UserFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.UserFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "user">,
) {
  return client.user.findMany(args);
}

export function persistApiOrganizationFindFirst<T extends Prisma.OrganizationFindFirstArgs>(
  args: Prisma.SelectSubset<T, Prisma.OrganizationFindFirstArgs>,
  client: Pick<Prisma.TransactionClient, "organization">,
) {
  return client.organization.findFirst(args);
}

export function persistApiTruvernFrameworkAssessmentFindFirst<T extends Prisma.TruvernFrameworkAssessmentFindFirstArgs>(
  args: Prisma.SelectSubset<T, Prisma.TruvernFrameworkAssessmentFindFirstArgs>,
  client: Pick<Prisma.TransactionClient, "truvernFrameworkAssessment">,
) {
  return client.truvernFrameworkAssessment.findFirst(args);
}

export function persistApiRemediationPackageFindUnique<T extends Prisma.RemediationPackageFindUniqueArgs>(
  args: Prisma.SelectSubset<T, Prisma.RemediationPackageFindUniqueArgs>,
  client: Pick<Prisma.TransactionClient, "remediationPackage">,
) {
  return client.remediationPackage.findUnique(args);
}

export function persistApiRemediationMessageFindMany<T extends Prisma.RemediationMessageFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.RemediationMessageFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "remediationMessage">,
) {
  return client.remediationMessage.findMany(args);
}

export function persistApiRemediationMessageCreate<T extends Prisma.RemediationMessageCreateArgs>(
  args: Prisma.SelectSubset<T, Prisma.RemediationMessageCreateArgs>,
  client: Pick<Prisma.TransactionClient, "remediationMessage">,
) {
  return client.remediationMessage.create(args);
}

export function persistApiReviewAssignmentFindUnique<T extends Prisma.ReviewAssignmentFindUniqueArgs>(
  args: Prisma.SelectSubset<T, Prisma.ReviewAssignmentFindUniqueArgs>,
  client: Pick<Prisma.TransactionClient, "reviewAssignment">,
) {
  return client.reviewAssignment.findUnique(args);
}

export function persistApiReviewAssignmentFindMany<T extends Prisma.ReviewAssignmentFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.ReviewAssignmentFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "reviewAssignment">,
) {
  return client.reviewAssignment.findMany(args);
}

export function persistApiUserCount<T extends Prisma.UserCountArgs>(
  args: Prisma.SelectSubset<T, Prisma.UserCountArgs>,
  client: Pick<Prisma.TransactionClient, "user">,
) {
  return client.user.count(args);
}

export function persistApiOrganizationCount<T extends Prisma.OrganizationCountArgs>(
  args: Prisma.SelectSubset<T, Prisma.OrganizationCountArgs>,
  client: Pick<Prisma.TransactionClient, "organization">,
) {
  return client.organization.count(args);
}

export function persistApiOrgMembershipFindUnique<T extends Prisma.OrgMembershipFindUniqueArgs>(
  args: Prisma.SelectSubset<T, Prisma.OrgMembershipFindUniqueArgs>,
  client: Pick<Prisma.TransactionClient, "orgMembership">,
) {
  return client.orgMembership.findUnique(args);
}

export function persistApiAssessmentFindMany<T extends Prisma.AssessmentFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.AssessmentFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "assessment">,
) {
  return client.assessment.findMany(args);
}

export function persistApiReviewRequestFindMany<T extends Prisma.ReviewRequestFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.ReviewRequestFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "reviewRequest">,
) {
  return client.reviewRequest.findMany(args);
}

export function persistApiTruvernCreditLedgerEntryFindMany<T extends Prisma.TruvernCreditLedgerEntryFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.TruvernCreditLedgerEntryFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "truvernCreditLedgerEntry">,
) {
  return client.truvernCreditLedgerEntry.findMany(args);
}

export function persistApiCommunicationConversationFindMany<T extends Prisma.CommunicationConversationFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.CommunicationConversationFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "communicationConversation">,
) {
  return client.communicationConversation.findMany(args);
}

export function persistApiTruvernFrameworkFindFirst<T extends Prisma.TruvernFrameworkFindFirstArgs>(
  args: Prisma.SelectSubset<T, Prisma.TruvernFrameworkFindFirstArgs>,
  client: Pick<Prisma.TransactionClient, "truvernFramework">,
) {
  return client.truvernFramework.findFirst(args);
}

export function persistApiTruvernAssessmentResponseCount<T extends Prisma.TruvernAssessmentResponseCountArgs>(
  args: Prisma.SelectSubset<T, Prisma.TruvernAssessmentResponseCountArgs>,
  client: Pick<Prisma.TransactionClient, "truvernAssessmentResponse">,
) {
  return client.truvernAssessmentResponse.count(args);
}

export function persistApiTruvernFrameworkAssessmentDelete<T extends Prisma.TruvernFrameworkAssessmentDeleteArgs>(
  args: Prisma.SelectSubset<T, Prisma.TruvernFrameworkAssessmentDeleteArgs>,
  client: Pick<Prisma.TransactionClient, "truvernFrameworkAssessment">,
) {
  return client.truvernFrameworkAssessment.delete(args);
}

export function persistApiAuditLogCount<T extends Prisma.AuditLogCountArgs>(
  args: Prisma.SelectSubset<T, Prisma.AuditLogCountArgs>,
  client: Pick<Prisma.TransactionClient, "auditLog">,
) {
  return client.auditLog.count(args);
}

export function persistApiAuditLogFindMany<T extends Prisma.AuditLogFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.AuditLogFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "auditLog">,
) {
  return client.auditLog.findMany(args);
}

export function persistApiTruvernAssessmentResponseFindMany<T extends Prisma.TruvernAssessmentResponseFindManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.TruvernAssessmentResponseFindManyArgs>,
  client: Pick<Prisma.TransactionClient, "truvernAssessmentResponse">,
) {
  return client.truvernAssessmentResponse.findMany(args);
}

export function persistApiAssessmentCount<T extends Prisma.AssessmentCountArgs>(
  args: Prisma.SelectSubset<T, Prisma.AssessmentCountArgs>,
  client: Pick<Prisma.TransactionClient, "assessment">,
) {
  return client.assessment.count(args);
}

export function persistApiReviewAssignmentCount<T extends Prisma.ReviewAssignmentCountArgs>(
  args: Prisma.SelectSubset<T, Prisma.ReviewAssignmentCountArgs>,
  client: Pick<Prisma.TransactionClient, "reviewAssignment">,
) {
  return client.reviewAssignment.count(args);
}

export function persistApiVendorContactFindFirst<T extends Prisma.VendorContactFindFirstArgs>(
  args: Prisma.SelectSubset<T, Prisma.VendorContactFindFirstArgs>,
  client: Pick<Prisma.TransactionClient, "vendorContact">,
) {
  return client.vendorContact.findFirst(args);
}

export function persistApiVendorContactUpdateMany<T extends Prisma.VendorContactUpdateManyArgs>(
  args: Prisma.SelectSubset<T, Prisma.VendorContactUpdateManyArgs>,
  client: Pick<Prisma.TransactionClient, "vendorContact">,
) {
  return client.vendorContact.updateMany(args);
}

export function persistApiVendorContactUpdate<T extends Prisma.VendorContactUpdateArgs>(
  args: Prisma.SelectSubset<T, Prisma.VendorContactUpdateArgs>,
  client: Pick<Prisma.TransactionClient, "vendorContact">,
) {
  return client.vendorContact.update(args);
}

export function persistApiVendorContactDelete<T extends Prisma.VendorContactDeleteArgs>(
  args: Prisma.SelectSubset<T, Prisma.VendorContactDeleteArgs>,
  client: Pick<Prisma.TransactionClient, "vendorContact">,
) {
  return client.vendorContact.delete(args);
}

export function persistApiVendorContactCreate<T extends Prisma.VendorContactCreateArgs>(
  args: Prisma.SelectSubset<T, Prisma.VendorContactCreateArgs>,
  client: Pick<Prisma.TransactionClient, "vendorContact">,
) {
  return client.vendorContact.create(args);
}


export function persistApiOrganizationFindUnique<T extends Prisma.OrganizationFindUniqueArgs>(
  args: Prisma.SelectSubset<T, Prisma.OrganizationFindUniqueArgs>,
  client: Pick<Prisma.TransactionClient, "organization">,
) {
  return client.organization.findUnique(args);
}
