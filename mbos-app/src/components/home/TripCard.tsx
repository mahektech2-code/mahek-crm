import React from 'react';
import { useFocusEffect } from 'expo-router';
import { color as C, weight } from '../../theme/tokens';
import { T } from '../ui/primitives';
import { TourCardShell } from './TourParts';
import { townsOf, tripsToShow, type Trip } from '../../data/trip';
import { dmy, hhmm, isoDate } from '../../lib/format';

/**
 * HIS TOUR'S TIMES, to read. HR starts, ends and corrects a tour; there is
 * nothing to press here.
 */
export function TripCard() {
  const [trips, setTrips] = React.useState<Trip[]>([]);

  useFocusEffect(
    React.useCallback(() => {
      const load = () => void tripsToShow().then(setTrips);
      load();
      const t = setInterval(load, 5000);
      return () => clearInterval(t);
    }, []),
  );

  if (!trips.length) return null;
  const at = (ms: number) => dmy(isoDate(new Date(ms))) + ', ' + hhmm(ms);

  return (
    <TourCardShell title="Tour">
      {trips.map((t) => (
        <React.Fragment key={t.id}>
          <T style={[{ fontSize: 14, lineHeight: 20, color: C.ink, marginTop: 6 }, weight(700)]}>
            {(townsOf(t) || 'Tour') + ' · ' + dmy(t.startDate) + ' to ' + dmy(t.endDate)}
          </T>
          <Line>{t.startedAt ? 'Started ' + at(t.startedAt) : 'Start not recorded yet'}</Line>
          <Line>{t.endedAt ? 'Ended ' + at(t.endedAt) : 'End not recorded yet'}</Line>
          {t.state !== 'Approved' ? <Line muted>Waiting for approval.</Line> : null}
        </React.Fragment>
      ))}
      <Line muted>HR records the start and end. Ask HR if a time is wrong.</Line>
    </TourCardShell>
  );
}

function Line({ children, muted = false }: { children: React.ReactNode; muted?: boolean }) {
  return <T style={{ fontSize: 14, lineHeight: 20, color: muted ? C.muted : C.ink, marginTop: 4 }}>{children}</T>;
}
