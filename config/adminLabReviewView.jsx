import React from 'react';
import { Box, Button, H3, Table, TableBody, TableCell, TableHead, TableRow, Text } from '@adminjs/design-system';

const documentLabels = {
  LAB_LICENCE: 'Lab licence',
  NABL: 'NABL certificate',
  OWNER_ID: 'Owner ID',
  PAN: 'PAN card',
  OTHER: 'Other document',
};

const documentStatuses = { PENDING: 'Pending review', OK: 'Approved', REJECTED: 'Rejected' };
const labStatuses = { DRAFT: 'Draft', SUBMITTED: 'Submitted', APPROVED: 'Approved', REJECTED: 'Rejected' };
const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const dateTime = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata',
});
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

function formatDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${dateTime.format(date)} IST` : null;
}

const withUnit = (value, unit) => value == null ? null : `${value} ${unit}`;
const currency = (value) => value == null ? null : money.format(value);

function Details({ fields }) {
  return (
    <Box as="dl" m={0}>
      {fields.map(([label, value]) => (
        <Box key={label} mb="lg">
          <Text as="dt" fontWeight="bold">{label}</Text>
          <Text as="dd" m={0} style={{ overflowWrap: 'anywhere' }}>{value || 'Not provided'}</Text>
        </Box>
      ))}
    </Box>
  );
}

function ReviewSection({ title, children }) {
  return (
    <Box as="section" mb="xl">
      <H3 mb="lg">{title}</H3>
      {children}
    </Box>
  );
}

function Documents({ documents }) {
  if (!documents.length) return <Text>No documents uploaded. The lab licence is required.</Text>;
  return (
    <Box overflowX="auto">
      {!documents.some(({ type }) => type === 'LAB_LICENCE') && <Text mb="lg">The required lab licence hasn’t been uploaded.</Text>}
      <Table aria-label="Uploaded documents">
        <TableHead>
          <TableRow>
            <TableCell as="th" scope="col">Document</TableCell>
            <TableCell as="th" scope="col">Status</TableCell>
            <TableCell as="th" scope="col">File</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {documents.map(({ index, type, status, note, openUrl }) => {
            const label = documentLabels[type] ?? 'Other document';
            return (
              <TableRow key={index}>
                <TableCell>{label}</TableCell>
                <TableCell>
                  {documentStatuses[status] ?? 'Not recorded'}
                  {note && <Text mt="sm">{note}</Text>}
                </TableCell>
                <TableCell>
                  {openUrl ? (
                    <Button as="a" size="sm" variant="outlined" href={openUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open ${label} in a new tab`}>
                      Open file
                    </Button>
                  ) : 'File unavailable'}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Box>
  );
}

export default function LabOnboardingReview({ record }) {
  const review = record.params.onboardingReview;
  if (!review) return <Text>Refresh the page to load the lab’s onboarding details.</Text>;

  const { lab, owner, documents, openingHours, policy, slotMatrix, activeTestCount, testsUrl } = review;
  const address = lab.address ?? {};
  const fullAddress = [address.line1, address.line2, address.city, address.state, address.zipCode, address.country].filter(Boolean).join(', ');
  const coordinates = lab.coordinates?.length === 2 ? `${lab.coordinates[1]}, ${lab.coordinates[0]}` : null;

  return (
    <Box variant="white" p={['lg', 'xl']}>
      <ReviewSection title="Uploaded documents">
        <Documents documents={documents} />
      </ReviewSection>

      <Box display="grid" gridTemplateColumns={['minmax(0, 1fr)', 'repeat(2, minmax(0, 1fr))']} gridGap="xl">
        <ReviewSection title="Review status">
          <Details fields={[
            ['Onboarding status', labStatuses[record.params.onboardingStatus]],
            ['Submitted', formatDate(review.submittedAt)],
            ['Last reviewed', formatDate(review.reviewedAt)],
            ['Review note', review.reviewNote],
          ]} />
        </ReviewSection>
        <ReviewSection title="Lab and owner">
          <Details fields={[
            ['Lab', lab.name], ['Lab email', lab.email], ['Lab phone', lab.phone],
            ['Address', fullAddress], ['Location (latitude, longitude)', coordinates],
            ['Owner', owner?.name], ['Owner email', owner?.email], ['Owner phone', owner?.phone],
          ]} />
        </ReviewSection>
        <ReviewSection title="Payment and catalog">
          <Details fields={[
            ['UPI ID', lab.upiId], ['UPI account holder', lab.upiName], ['Active tests', String(activeTestCount)],
          ]} />
          <Button as="a" variant="outlined" href={testsUrl}>View lab tests</Button>
        </ReviewSection>
        <ReviewSection title="Opening hours">
          <Details fields={weekdays.map((day) => {
            const hours = openingHours?.[day.toLowerCase()];
            const schedule = hours?.open && hours?.close ? `${hours.open} – ${hours.close}` : null;
            return [day, hours?.isClosed ? 'Closed' : schedule];
          })} />
        </ReviewSection>
        <ReviewSection title="Booking policy">
          <Details fields={[
            ['Booking slots', withUnit(slotMatrix?.duration, 'minutes')],
            ['Slot interval', withUnit(slotMatrix?.intervalMinutes, 'minutes')],
            ['Bookings per slot', slotMatrix?.maxBookingsPerSlot?.toString()],
            ['Response window', withUnit(policy?.responseSlaMinutes, 'minutes')],
            ['Reschedule cutoff', withUnit(policy?.rescheduleCutoffHours, 'hours')],
            ['Reschedules per booking', policy?.maxReschedulesPerBooking?.toString()],
            ['Cancellation cutoff', withUnit(policy?.cancellationCutoffHours, 'hours')],
            ['Cancellation fee', currency(policy?.cancellationFee)],
            ['No-show grace period', withUnit(policy?.noShowGraceMinutes, 'minutes')],
            ['No-show fee', currency(policy?.noShowFee)],
            ['Home collection fee', currency(policy?.homeCollectionFee)],
            ['Home collection fee waived above', currency(policy?.homeCollectionWaiverAbove)],
          ]} />
        </ReviewSection>
      </Box>
    </Box>
  );
}
