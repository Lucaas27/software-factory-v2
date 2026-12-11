import { GoalPage } from "../../../../components/pages/goal-page";

export const metadata = { title: "Goal · Software Factory" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <GoalPage id={(await params).id} />;
}
