import { Phone } from 'lucide-react';
import { Card, EmptyState, PageHeader } from '../components/ui';

export default function TelephonyPage() {
  return (
    <div className="page">
      <PageHeader eyebrow="Телефония" title="Телефония" />
      <Card>
        <EmptyState
          title="Раздел «Телефония» в разработке"
          text="Здесь появится аналитика звонков и нагрузки на телефонные линии."
        />
      </Card>
      <div className="page-note">
        <Phone size={14} />
        Раздел добавлен в навигацию; наполнение появится позже.
      </div>
    </div>
  );
}
